import { randomUUID } from 'node:crypto';
import {
  AcceptanceCheckKind,
  AppError,
  ErrorCode,
  InboxKind,
  InboxStatus,
  isCodeReviewStep,
  isFrontendWorkflow,
  isPerformanceVerifyNode,
  isTaskCodeReview,
  NodeStatus,
  PERF_BASELINE_NODE_KEY,
  PERF_DIAGNOSE_WORKFLOW_KEY,
  TaskEvent,
  TaskFailedPhase,
  type TaskResultDTO,
  TaskStatus,
  WorkflowDeliverable,
} from '@aw/shared';
import { diffCommits, runGit } from '../git/index.ts';
import type { Node } from '../nodes/index.ts';
import { latestFinishedCodeReview } from './tasks.code-review.ts';
import { taskDiffBase } from './tasks.diff.ts';
import { frontendVerified } from './tasks.frontend.ts';
import { assertCleanDiagnosis } from './tasks.performance.ts';
import type { TaskState, TasksServiceDeps } from './tasks.state.ts';

/** Leaf nodes: no other node depends on them; their summaries describe the outcome of a report workflow. */
const leavesOf = (nodes: readonly Node[]) =>
  nodes.filter((n) => !nodes.some((other) => other.dependsOn.includes(n.key)));

/**
 * Derived task events from the scheduler (09 §2): every node finished → review with the result card (M3-10);
 * a node failed with nothing left running → the running phase failed.
 */
export function createTaskResults(deps: TasksServiceDeps, state: TaskState) {
  const { unit, inbox, nodes, plans, worktrees, workflows } = deps;
  const { get, move, fail } = state;

  /** The result card: diff against the base commit, check outcomes, node summaries and assumptions (10 §tasks). */
  async function computeResult(taskId: string): Promise<TaskResultDTO> {
    const task = get(taskId);
    const worktree = worktrees.readyByTask(taskId, task.projectId);
    if (worktree === undefined) throw new AppError(ErrorCode.NotFound, `Task ${task.key} has no worktree`);
    if (task.workflowKey === PERF_DIAGNOSE_WORKFLOW_KEY) await assertCleanDiagnosis(worktree.path, worktree.baseCommit);
    const head = (await runGit(['rev-parse', 'HEAD'], { cwd: worktree.path })).stdout.trim();
    const target = task.performanceOptimization === null ? task.baseBranch : state.performanceTargetBranch(task);
    const files = await diffCommits(worktree.path, await taskDiffBase(worktree, target), head);
    worktrees.assertCurrentCheckout(worktree);
    const steps = nodes.listByTask(taskId);
    const done = steps.flatMap((node) =>
      node.status === NodeStatus.Done && node.result !== null ? [{ node, result: node.result }] : [],
    );
    const nodeSummaries = done.map(({ node, result }) => ({
      key: node.key,
      title: node.title,
      summary: result.summary,
    }));
    const workflow = workflows.get(task.workflowId);
    const report = workflow.deliverable === WorkflowDeliverable.Report;
    // 跳过中间步骤会让旧审查也成为叶节点。审查只取最近完成的一轮，其他末步仍保留。
    const review = isTaskCodeReview(workflow) ? latestFinishedCodeReview(steps) : undefined;
    const summaryKeys = new Set(
      leavesOf(done.map((d) => d.node))
        .filter((node) => !review || !isCodeReviewStep(node))
        .map((node) => node.key),
    );
    if (review) summaryKeys.add(review.key);
    const summarized = report ? nodeSummaries.filter((s) => summaryKeys.has(s.key)) : nodeSummaries;
    const assumed = inbox
      .list({ taskId, kind: InboxKind.Question }, InboxStatus.Resolved)
      .flatMap((item) => (item.response !== null && 'assumed' in item.response ? [item.response.value] : []));
    const browserCaseReport = done.find(({ result }) => result.browserCaseReport !== undefined)?.result
      .browserCaseReport;
    const diagnosis = done.findLast(({ result }) => result.performanceDiagnosis !== undefined)?.result;
    if (task.workflowKey === PERF_DIAGNOSE_WORKFLOW_KEY && diagnosis === undefined)
      throw new AppError(ErrorCode.PerformanceDiagnosisFailed, 'The performance diagnosis report is missing');
    const baseline = done.find(({ node }) => node.key === PERF_BASELINE_NODE_KEY)?.result.performanceRun;
    const verification = steps.findLast(({ key }) => isPerformanceVerifyNode(key));
    const candidate = verification?.status === NodeStatus.Done ? verification.result?.performanceRun : undefined;
    if (task.performanceOptimization !== null && (baseline === undefined || candidate === undefined))
      throw new AppError(ErrorCode.PerformanceDiagnosisFailed, 'A verified optimization needs both measurement phases');
    return {
      ...(baseline === undefined || candidate === undefined
        ? {}
        : { performanceOptimization: { baseline, candidate } }),
      ...(diagnosis?.performanceDiagnosis === undefined
        ? {}
        : { performanceDiagnosis: diagnosis.performanceDiagnosis }),
      ...(browserCaseReport === undefined ? {} : { browserCaseReport }),
      ...(isFrontendWorkflow(workflow) ? { frontendVerified: frontendVerified(steps) } : {}),
      summary:
        diagnosis === undefined
          ? summarized.length === 1
            ? summarized.map((s) => s.summary).join('')
            : summarized.map((s) => `**${s.title}**\n\n${s.summary}`).join('\n\n')
          : diagnosis.summary,
      filesChanged: files.length,
      insertions: files.reduce((sum, f) => sum + (f.additions ?? 0), 0),
      deletions: files.reduce((sum, f) => sum + (f.deletions ?? 0), 0),
      files,
      checks: done.flatMap(({ node }) =>
        (node.checkResults ?? []).map((c) => ({
          nodeKey: node.key,
          nodeTitle: node.title,
          nodeId: node.id,
          commitSha: node.commitSha,
          evidence: c,
          ...(c.kind === AcceptanceCheckKind.Command && c.autoSelection ? { autoSelection: c.autoSelection } : {}),
          evidenceId: randomUUID(),
          kind: c.kind,
          passed: c.passed,
          command: c.kind === AcceptanceCheckKind.Command ? c.command : null,
          skipped: c.kind !== AcceptanceCheckKind.AiReview && c.skipped,
        })),
      ),
      nodeSummaries,
      assumptions: [
        ...(plans.confirmed(taskId)?.assumptions ?? []),
        ...done.flatMap(({ result }) => result.assumptions ?? []),
        ...assumed,
      ],
    };
  }

  return {
    /** `all_nodes_finished` → review: the result card and a delivery item (09 §2). */
    async finishRunning(taskId: string): Promise<void> {
      let result: TaskResultDTO;
      try {
        result = await computeResult(taskId);
      } catch (error) {
        if (
          !(
            error instanceof AppError &&
            (error.code === ErrorCode.PerformanceDiagnosisFailed ||
              error.code === ErrorCode.AssistantWorkspaceUnavailable)
          )
        )
          throw error;
        const task = get(taskId);
        if (task.status === TaskStatus.Running) fail(task, TaskFailedPhase.Running, error.toInfo());
        return;
      }
      const task = get(taskId);
      // Cancelled while the result was computed.
      if (task.status !== TaskStatus.Running) return;
      unit.transact(() => {
        move(task, TaskEvent.AllNodesFinished, undefined, { result });
        if (result.frontendVerified === false) return;
        inbox.create({
          kind: InboxKind.Delivery,
          taskId,
          nodeId: null,
          attemptId: null,
          title: task.title,
          payload: {},
        });
      });
    },

    /**
     * `fail` in running: a node used up its budget, or its check command could not run (D116), and nothing else is
     * still working (09 §2).
     */
    failRunning(taskId: string): void {
      const task = get(taskId);
      const failed = nodes.listByTask(taskId).find((n) => n.status === NodeStatus.Failed);
      if (failed === undefined) throw new Error(`Task ${task.key} has no failed node`);
      const worktree = worktrees.findByTask(taskId);
      if (worktree && !worktrees.isCurrentCheckout(worktree)) {
        fail(task, TaskFailedPhase.Running, {
          code: ErrorCode.AssistantWorkspaceUnavailable,
          message: 'The task checkout changed. Restore its registered branch before retrying.',
        });
        return;
      }
      const step = { nodeKey: failed.key, nodeTitle: failed.title };
      const unrunnable = nodes.unrunnableCheck(failed);
      const failedCommand = nodes.failedCommand(failed);
      const scope = nodes.failedDiffScope(failed);
      if (scope !== null) {
        fail(task, TaskFailedPhase.Running, {
          code: ErrorCode.DiffScopeExceeded,
          message: 'Changes are outside the allowed paths',
          details: { ...step, outside: scope.outside },
        });
        return;
      }
      fail(
        task,
        TaskFailedPhase.Running,
        unrunnable === null
          ? {
              code: ErrorCode.NodeAttemptsExhausted,
              message: `Step ${failed.key} failed after ${failed.attemptCount} attempts`,
              details: {
                ...step,
                feedback: failed.retryFeedback,
                command: failedCommand?.autoSelection?.source === 'idea' ? null : (failedCommand?.command ?? null),
              },
            }
          : unrunnable.kind === AcceptanceCheckKind.Command
            ? {
                code: ErrorCode.CheckCommandUnrunnable,
                message: `Step ${failed.key} check \`${unrunnable.command}\` cannot run: ${unrunnable.program} ${unrunnable.reason}`,
                details: {
                  ...step,
                  command: unrunnable.command,
                  program: unrunnable.program,
                  reason: unrunnable.reason,
                },
              }
            : {
                code: ErrorCode.BrowserCheckUnrunnable,
                message: `Step ${failed.key} page check cannot run: ${unrunnable.reason}`,
                details: { ...step, reason: unrunnable.reason, logTail: unrunnable.logTail },
              },
      );
    },
  };
}
