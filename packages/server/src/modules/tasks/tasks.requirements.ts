import {
  AppError,
  DeliveryStatus,
  ErrorCode,
  isUnmet,
  type RequirementItemInput,
  RequirementResultSource,
  type RequirementsDeliverySummary,
  type TaskRequirementsDTO,
  TaskStatus,
  WorktreeStatus,
} from '@aw/shared';
import { runGit } from '../git/index.ts';
import { deliveredRequirements } from '../timeline/index.ts';
import type { Task } from './tasks.repo.ts';
import type { TaskState, TasksServiceDeps } from './tasks.state.ts';

/** While the AI is not working on the task (31 §2.1): before it starts, while its plan waits, and in review. */
const EDITABLE: readonly TaskStatus[] = [TaskStatus.Draft, TaskStatus.PlanReview, TaskStatus.Review];

/** A task's acceptance checklist (31): when it may change, and its items' states against the task's current commit. */
export function createTaskRequirements(deps: TasksServiceDeps, state: TaskState) {
  const { db, deliveries, unit, worktrees, requirements } = deps;

  // 申请确认和实际保存共用业务条件。用户等待确认期间任务仍可能继续流转。
  function assertRequirementsEditable(taskId: string) {
    const task = state.get(taskId);
    if (!EDITABLE.includes(task.status))
      throw new AppError(ErrorCode.RequirementsNotEditable, `Task ${task.key} is ${task.status}`, {
        status: task.status,
      });
  }

  /** The task branch's commit in its worktree; unknown once the worktree is gone. */
  async function currentCommit(task: Task): Promise<string | null> {
    const worktree = worktrees.findByTask(task.id);
    if (worktree?.status !== WorktreeStatus.Ready || !worktrees.isCurrentCheckout(worktree)) return null;
    return (await runGit(['rev-parse', 'HEAD'], { cwd: worktree.path })).stdout.trim();
  }

  async function view(taskId: string): Promise<TaskRequirementsDTO> {
    const task = state.get(taskId);
    if (task.status === TaskStatus.Completed) {
      const delivery = deliveries.latest(task.id);
      const snapshot =
        delivery?.status === DeliveryStatus.Succeeded
          ? deliveredRequirements(db, new Map([[task.id, delivery.id]])).get(delivery.id)
          : undefined;
      return requirements.view(task.id, snapshot?.commitSha ?? null);
    }
    return requirements.view(task.id, await currentCommit(task));
  }

  return {
    async coverageTasks(taskIds: readonly string[]) {
      const summaries = state.summaries(state.repo.list({ ids: taskIds }));
      const lastDeliveries = deliveries.latestOf(taskIds);
      const trees = new Map(worktrees.listByTasks(taskIds).map((tree) => [tree.taskId, tree]));
      const successfulDeliveries = new Map(
        [...lastDeliveries].flatMap(([taskId, delivery]) =>
          delivery.status === DeliveryStatus.Succeeded ? [[taskId, delivery.id] as const] : [],
        ),
      );
      const snapshots = deliveredRequirements(db, successfulDeliveries);
      const commits = new Map(
        await Promise.all(
          summaries.map(async (task): Promise<[string, string | null]> => {
            if (task.status === TaskStatus.Completed) {
              // Squash、merge 和 rebase 都可能改写 SHA。保留交付时实际核验的来源提交。
              const delivery = lastDeliveries.get(task.id);
              return [task.id, delivery === undefined ? null : (snapshots.get(delivery.id)?.commitSha ?? null)];
            }
            const tree = trees.get(task.id);
            return [
              task.id,
              task.status === TaskStatus.Cancelled ||
              tree?.status !== WorktreeStatus.Ready ||
              !worktrees.isCurrentCheckout(tree)
                ? null
                : (await runGit(['rev-parse', 'HEAD'], { cwd: tree.path })).stdout.trim(),
            ];
          }),
        ),
      );
      const traces = requirements.tracesOf(commits);
      return summaries.map((task) => ({
        task,
        delivery: lastDeliveries.get(task.id) ?? null,
        commitSha: commits.get(task.id) ?? null,
        requirements: traces.get(task.id) ?? [],
      }));
    },
    requirements: view,
    assertRequirementsEditable,
    requirementHistory: (taskId: string, revisionId: string) => requirements.history(state.get(taskId).id, revisionId),

    /** Saves the whole checklist as a new version (31 §2.1); its earlier conclusions become stale. */
    async replaceRequirements(taskId: string, items: readonly RequirementItemInput[]): Promise<TaskRequirementsDTO> {
      assertRequirementsEditable(taskId);
      unit.transact(() => {
        requirements.save(taskId, items);
        state.publish(taskId);
      });
      return view(taskId);
    },

    /** The user's own conclusion on one item (31 §2.3): for the result being reviewed, about its current commit. */
    async decideRequirement(
      taskId: string,
      itemId: string,
      decision: { conclusion: 'pass' | 'fail' | 'waive'; note: string },
    ): Promise<TaskRequirementsDTO> {
      const task = state.get(taskId);
      const commitSha = await currentCommit(task);
      if (task.status !== TaskStatus.Review || commitSha === null) {
        throw new AppError(ErrorCode.RequirementsNotEditable, `Task ${task.key} is not waiting for review`, {
          status: task.status,
        });
      }
      if (!requirements.current(task.id)?.items.some((item) => item.id === itemId)) {
        throw new AppError(ErrorCode.NotFound, `No item ${itemId} in the checklist`, { itemId });
      }
      unit.transact(() => {
        requirements.record(task.id, [
          { itemId, source: RequirementResultSource.User, ...decision, output: null, nodeId: null, commitSha },
        ]);
        state.publish(task.id);
      });
      return view(task.id);
    },

    /**
     * Before delivery (31 §4): what the checklist says now, to keep with the delivery. Required items that are not
     * met need the user's acceptance of exactly this version; null without a checklist.
     */
    async deliveryCheck(taskId: string, acknowledged: string | undefined): Promise<RequirementsDeliverySummary | null> {
      const task = state.get(taskId);
      const commitSha = await currentCommit(task);
      const { revision, items } = requirements.view(task.id, commitSha);
      if (revision === null) return null;
      const unmet = items.filter((item) => item.required && isUnmet(item.status));
      if (unmet.length > 0 && acknowledged !== revision.id) {
        throw new AppError(ErrorCode.RequirementsUnacknowledged, 'Required checklist items are not met', {
          revisionId: revision.id,
          items: unmet.map(({ id, title, status }) => ({ id, title, status })),
        });
      }
      return {
        revisionId: revision.id,
        commitSha,
        items: items.map(({ id, title, required, status }) => ({ id, title, required, status })),
      };
    },
  };
}
