import {
  AppError,
  type ArtifactVersion,
  type DeliverRequest,
  type DeliveryDTO,
  DeliveryStrategy,
  ErrorCode,
  type ErrorInfo,
  type HostingRef,
  InboxKind,
  isLocalMerge,
  type RequirementsDeliverySummary,
  TaskEvent,
  TaskEventEntity,
  TaskStatus,
  taskMachine,
  transition,
  WorkflowDeliverable,
  WorktreeStatus,
  withRequestedBy,
} from '@aw/shared';
import {
  checkDeliverable,
  checkDeliverySource,
  type DeliverySource,
  type MergeOutcome,
  mergeLocally,
  pushBranch,
} from '../delivery/index.ts';
import { branchExists, pathsOutsideDiffScope, readConfiguredIdentity, runGit } from '../git/index.ts';
import type { GitHostingProvider } from '../hosting/index.ts';
import { latestTaskEventId } from '../timeline/index.ts';
import type { Worktree } from '../worktrees/index.ts';
import { taskDiffBase } from './tasks.diff.ts';
import type { Task } from './tasks.repo.ts';
import type { TaskState, TasksServiceDeps } from './tasks.state.ts';

const errorInfoOf = (err: unknown): ErrorInfo =>
  err instanceof AppError ? err.toInfo() : { code: ErrorCode.InternalError, message: String(err) };

/**
 * Delivering a task in review (11 §5.3, 09 §7): checks first (nothing changes when they fail), then `merging` with a
 * delivery record, the merge or pull request, and the outcome; a completed task's worktree is removed.
 */
export function createTaskDelivery(deps: TasksServiceDeps, state: TaskState) {
  const { db, unit, clock, log, settings, projects, workflows, worktrees, inbox, deliveries, locks } = deps;
  const { get, move } = state;

  /**
   * The latest delivery of the current review round (11 §5.2): made after the task last reached review. Once the AI
   * was sent back (再改改 / 解决冲突), an earlier conflict or failure no longer describes the task.
   */
  function current(taskId: string): DeliveryDTO | null {
    const delivery = deliveries.latest(taskId);
    if (delivery === undefined) return null;
    const reviewed = latestTaskEventId(db, taskId, { entity: TaskEventEntity.Task, type: TaskEvent.AllNodesFinished });
    const started = latestTaskEventId(db, taskId, {
      entity: TaskEventEntity.Delivery,
      type: 'note',
      entityId: delivery.id,
    });
    return started > reviewed ? delivery : null;
  }

  function readyWorktree(task: Task): Worktree {
    const worktree = worktrees.findByTask(task.id);
    if (worktree?.status !== WorktreeStatus.Ready) throw new Error(`Task ${task.key} in review has no worktree`);
    return worktree;
  }

  /** The task is done: its delivery item is resolved by it (11 §7). */
  function recordSuccess(
    taskId: string,
    delivery: DeliveryDTO,
    result: { commitSha?: string; prUrl?: string; diffBase?: string; diffHead?: string; remoteRef?: HostingRef },
  ) {
    unit.transact(() => {
      const task = get(taskId);
      const event = task.status === TaskStatus.Review ? TaskEvent.Deliver : TaskEvent.DeliverySucceeded;
      deliveries.succeed(delivery.id, result);
      move(task, event, TaskStatus.Completed, { finishedAt: clock.now() });
      inbox.resolveOpen({ taskId, kind: InboxKind.Delivery }, { deliveryId: delivery.id });
    });
  }

  /** A completed task's worktree goes (09 §2); a pull request keeps its branch, after a merge the setting decides. */
  async function cleanUp(
    task: Task,
    worktree: Worktree,
    strategy: DeliveryStrategy,
    deliveredCommit?: string,
  ): Promise<void> {
    const deleteBranch = strategy !== DeliveryStrategy.PullRequest && settings.get('delivery.deleteBranchAfterMerge');
    try {
      await deps.attempts.waitForEndCommands(task.id);
      await worktrees.remove(worktree, {
        repoPath: projects.getRepository(task.projectId).repoPath,
        deleteBranch,
        ...(deliveredCommit && {
          async protectChanges() {
            await checkDeliverySource(worktree.path, worktree.branch, deliveredCommit);
          },
        }),
      });
    } catch (err) {
      // The task is delivered either way; the failure stays on the worktree (status error) for the Git console.
      if (!(err instanceof AppError)) throw err;
      log.warn({ err, taskId: task.id }, 'worktree removal after delivery failed');
    }
  }

  /** The delivery could not be made: the task goes back to review for another try (09 §7). */
  function recordFailure(taskId: string, delivery: DeliveryDTO, err: unknown): void {
    unit.transact(() => {
      deliveries.fail(delivery.id, errorInfoOf(err));
      move(get(taskId), TaskEvent.DeliveryFailed);
    });
  }

  async function mergeTask(
    task: Task,
    delivery: DeliveryDTO,
    worktree: Worktree,
    source: DeliverySource,
    repoPath: string,
    reviewedDocuments: NonNullable<ArtifactVersion['repository']>[] | undefined,
  ): Promise<void> {
    const strategy = delivery.strategy;
    if (!isLocalMerge(strategy)) throw new Error(`Strategy ${strategy} is not a local merge`);
    let outcome: MergeOutcome;
    try {
      outcome = await mergeLocally(locks, {
        acquireWrite: deps.acquireWrite,
        repoPath,
        source,
        targetBranch: delivery.targetBranch,
        strategy,
        message: withRequestedBy(`${task.title} (${task.key})`, await readConfiguredIdentity(repoPath)),
        identity: settings.get('git.commitIdentity'),
        reviewedDocuments,
      });
    } catch (err) {
      recordFailure(task.id, delivery, err);
      if (err instanceof AppError) return;
      throw err;
    }
    if (outcome.merged) {
      recordSuccess(task.id, delivery, {
        commitSha: outcome.commitSha,
        ...(outcome.diffBase === undefined ? {} : { diffBase: outcome.diffBase }),
        diffHead: outcome.commitSha,
      });
      await cleanUp(task, worktree, strategy, strategy === DeliveryStrategy.Rebase ? outcome.commitSha : source.commit);
      return;
    }
    const { conflictFiles } = outcome;
    unit.transact(() => {
      deliveries.conflict(delivery.id, conflictFiles, {
        code: ErrorCode.DeliveryConflict,
        message: 'Merging the task branch conflicts with the target branch',
        details: { files: conflictFiles },
      });
      move(get(task.id), TaskEvent.DeliveryConflict);
    });
  }

  /** Pushes the branch and opens the pull request on the project's platform, unless one is open (11 §5.3). */
  async function openPullRequest(
    task: Task,
    delivery: DeliveryDTO,
    worktree: Worktree,
    source: DeliverySource,
    hosting: GitHostingProvider & { ref: HostingRef },
    pr: { title: string; body: string },
    reviewedDocuments: NonNullable<ArtifactVersion['repository']>[] | undefined,
  ): Promise<void> {
    let url: string;
    let diff: { diffBase: string; diffHead: string };
    try {
      const { repoPath } = projects.getRepository(task.projectId);
      diff = await pushBranch(locks, {
        repoPath,
        source,
        targetBranch: delivery.targetBranch,
        authorization: hosting.gitAuthorization(),
        network: await deps.gitNetwork(),
        reviewedDocuments,
      });
      // After a revision from review comments the push updates the pull request already open (21 §5).
      const open = await hosting.findOpenPullRequest(worktree.branch, delivery.targetBranch);
      ({ url } =
        open ??
        (await hosting.createPullRequest({
          head: worktree.branch,
          base: delivery.targetBranch,
          title: pr.title,
          body: pr.body,
        })));
    } catch (err) {
      recordFailure(task.id, delivery, err);
      if (err instanceof AppError) return;
      throw err;
    }
    recordSuccess(task.id, delivery, { prUrl: url, remoteRef: hosting.ref, ...diff });
    await cleanUp(task, worktree, delivery.strategy, source.commit);
  }

  return {
    current,
    async deliver(
      taskId: string,
      request: Omit<DeliverRequest, 'id'>,
      requirements: RequirementsDeliverySummary | null,
      reviewedDocuments?: NonNullable<ArtifactVersion['repository']>[] | undefined,
    ): Promise<void> {
      const task = get(taskId);
      transition(taskMachine, task.status, TaskEvent.Deliver, TaskStatus.Merging);
      /**
       * The checklist the user acknowledged is the one delivered (31 §4): checked again in the transaction that
       * starts the delivery, since it may be saved anew while the Git checks run. After that it can no longer change.
       */
      const assertChecklistUnchanged = () => {
        const current = deps.requirements.current(taskId)?.id ?? null;
        if (current !== (requirements?.revisionId ?? null)) {
          throw new AppError(ErrorCode.RequirementsUnacknowledged, 'The checklist changed since it was checked', {
            revisionId: current,
          });
        }
      };
      const report = workflows.get(task.workflowId).deliverable === WorkflowDeliverable.Report;
      if (report !== (request.strategy === DeliveryStrategy.ReportOnly)) {
        throw new AppError(
          ErrorCode.ValidationFailed,
          report ? 'A report is finished with report_only' : 'report_only is for report workflows',
          { issues: [{ path: ['strategy'], message: `not allowed for this task: ${request.strategy}` }] },
        );
      }
      if (report) {
        // A report needs no merge: it is accepted as it is.
        unit.transact(() => {
          assertChecklistUnchanged();
          const delivery = deliveries.start({
            taskId,
            strategy: DeliveryStrategy.ReportOnly,
            targetBranch: task.baseBranch,
            requirements,
          });
          recordSuccess(taskId, delivery, {});
        });
        await cleanUp(task, readyWorktree(task), DeliveryStrategy.ReportOnly);
        return;
      }
      const worktree = readyWorktree(task);
      worktrees.assertCurrentCheckout(worktree);
      const { repoPath } = projects.getRepository(task.projectId);
      const targetBranch = request.targetBranch ?? task.baseBranch;
      if (targetBranch === worktree.branch) {
        throw new AppError(ErrorCode.ValidationFailed, 'The delivery target must differ from the task branch');
      }
      const scope = task.performanceOptimization;
      if (scope !== null && (await branchExists(repoPath, targetBranch))) {
        const base = await taskDiffBase(worktree, targetBranch);
        const outside = await pathsOutsideDiffScope(worktree.path, base, scope.paths);
        if (outside.length > 0)
          throw new AppError(ErrorCode.DiffScopeExceeded, 'Changes are outside the allowed paths', { outside });
        const { stdout } = await runGit(['rev-parse', 'HEAD'], { cwd: worktree.path });
        if (task.result?.performanceOptimization?.candidate.commit !== stdout.trim())
          throw new AppError(
            ErrorCode.PerformanceVerificationRequired,
            'Verify the current performance candidate before delivering',
          );
      }
      const source = await checkDeliverable({
        repoPath,
        worktreePath: worktree.path,
        branch: worktree.branch,
        expectedCommit: requirements?.commitSha ?? task.result?.performanceOptimization?.candidate.commit ?? null,
        revalidate: () => worktrees.verifyDelivery(worktree),
        targetBranch,
        checkTargetWorktree: isLocalMerge(request.strategy),
      });
      const hosting =
        request.strategy === DeliveryStrategy.PullRequest ? await projects.hostingOf(task.projectId) : undefined;
      const delivery = unit.transact(() => {
        assertChecklistUnchanged();
        const started = deliveries.start({ taskId, strategy: request.strategy, targetBranch, requirements });
        move(task, TaskEvent.Deliver, TaskStatus.Merging);
        return started;
      });
      if (hosting === undefined) await mergeTask(task, delivery, worktree, source, repoPath, reviewedDocuments);
      else {
        const pr = request.pr ?? { title: task.title, body: task.result?.summary ?? '' };
        await openPullRequest(task, delivery, worktree, source, hosting, pr, reviewedDocuments);
      }
    },

    lastDelivery: current,

    /** Startup: a delivery cut short by the previous run failed; its task waits in review for another try. */
    recover(): void {
      for (const delivery of deliveries.listRunning()) {
        unit.transact(() => {
          deliveries.fail(delivery.id, {
            code: ErrorCode.DeliveryInterrupted,
            message: 'The app stopped while the delivery ran',
          });
          move(get(delivery.taskId), TaskEvent.DeliveryFailed);
        });
      }
    },
  };
}
