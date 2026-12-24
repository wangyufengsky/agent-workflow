import { BuiltinWorkflowKey, EMPTY_SECTION, PromptName, renderTemplate } from '@aw/builtin';
import {
  AcceptanceCheckKind,
  AppError,
  type AttemptDTO,
  AttemptKind,
  AttemptStatus,
  browserTestSubmitTool,
  CHECK_KIND_ORDER,
  type CheckResult,
  type CheckUnrunnableReason,
  COMPARISON_REPLAY_STEP,
  ErrorCode,
  FunctionalTestStatus,
  InboxKind,
  isFunctionalTestNode,
  isPerformanceRunNode,
  MCP_TOOL_PREFIX,
  McpToolName,
  NodeEvent,
  NodeKind,
  type NodeResult,
  NodeStatus,
  nodeMachine,
  type PageCheckUnrunnable,
  PERF_BASELINE_NODE_KEY,
  PROJECT_CHECK_PLACEHOLDER,
  type ResultNext,
  transition,
  withRequestedBy,
} from '@aw/shared';
import type { CommandCheckResult } from '../acceptance/index.ts';
import type { Attempt } from '../attempts/index.ts';
import {
  backendCommitter,
  hasMergeHead,
  mergeBase,
  pathsOutsideDiffScope,
  readConfiguredIdentity,
  runGit,
} from '../git/index.ts';
import { runAutomaticCheck } from './nodes.project-check.ts';
import type { createNodesRepo, Node, NodeChanges } from './nodes.repo.ts';
import {
  feedbackFromAttempt,
  feedbackFromChecks,
  feedbackFromRejection,
  nextAfterFailure,
  nodeSessionAgent,
} from './nodes.rules.ts';
import type { NodeRunContext, NodesServiceDeps } from './nodes.types.ts';

/** A check the app's environment could not run, and why (D116): a command, or the page check's preview (29 §7.4). */
export type UnrunnableCheck =
  | { kind: typeof AcceptanceCheckKind.Command; command: string; program: string; reason: CheckUnrunnableReason }
  | { kind: typeof AcceptanceCheckKind.Browser; reason: PageCheckUnrunnable; logTail: string };

type NodeState = {
  repo: ReturnType<typeof createNodesRepo>;
  get(id: string): Node;
  move(node: Node, event: NodeEvent, to?: NodeStatus, changes?: NodeChanges): Node;
};

/**
 * Running a node (09 §3): dispatching its execute attempt, receiving the result, verifying it, committing the work
 * when the node is done, and reacting to attempts that end without a result.
 */
export function createNodeRunner(deps: NodesServiceDeps, { repo, get, move }: NodeState) {
  const { unit, clock, log, attempts, acceptance, inbox, roles, settings, prompts, locks } = deps;
  /** Verifications in progress, by node, so cancelling the task can stop them. */
  const verifications = new Map<string, AbortController>();
  const repositoryRuns = new Map<string, { controller: AbortController; settled: Promise<void> }>();
  let repositoryRunsClosing = false;
  const isRepositoryRunNode = (node: Node) =>
    (node.key === COMPARISON_REPLAY_STEP && deps.isComparisonReplayTask(node.taskId)) ||
    (isPerformanceRunNode(node.key) && deps.isPerformanceTask(node.taskId));
  /** Told, inside the transaction that finishes it, when a verify step is done and which commit it verified. */
  const verifiedListeners: Array<(node: Node, commitSha: string) => void> = [];

  /** Another attempt while budget remains, otherwise failed (09 §3). */
  function fail(node: Node, event: NodeEvent, feedback: string, changes: NodeChanges = {}): Node {
    const to =
      deps.isBrowserTestTask?.(node.taskId) === true || isRepositoryRunNode(node)
        ? NodeStatus.Failed
        : nextAfterFailure(node.attemptCount, settings.get('node.maxAttempts'));
    return move(node, event, to, {
      ...changes,
      retryFeedback: feedback,
      ...(to === NodeStatus.Failed ? { finishedAt: clock.now() } : {}),
    });
  }

  /** Back to ready without using budget: the work was lost with the runtime or the app (09 §3 restart rules). */
  function interrupt(node: Node): Node {
    return move(node, NodeEvent.Interrupted, NodeStatus.Ready, { attemptCount: Math.max(0, node.attemptCount - 1) });
  }

  /**
   * The backend commits a finished node's changes (09 §3); none → no commit. A merge in progress (the target branch
   * merged in for a conflict resolution, 13 §4) is concluded by this commit even when it brings no changes.
   */
  async function commit(node: Node, ctx: NodeRunContext): Promise<string | null> {
    if (
      ctx.workflowKey === BuiltinWorkflowKey.PerformanceDiagnosis ||
      (ctx.performanceOptimization !== undefined && isPerformanceRunNode(node.key))
    )
      return null;
    return locks.run(ctx.repoPath, async () => {
      const cwd = ctx.directory;
      ctx.assertCheckout();
      const { stdout } = await runGit(['status', '--porcelain'], { cwd });
      if (stdout.trim() === '' && !(await hasMergeHead(cwd))) return null;
      ctx.assertCheckout();
      await runGit(['add', '-A'], { cwd });
      // The node's acceptance checks are the gate; the user's hooks may be slow or interactive.
      // The user who runs the task is named in a trailer, so that the team page can count it as theirs (D130).
      const message = withRequestedBy(`${ctx.taskKey} ${node.title}`, await readConfiguredIdentity(ctx.repoPath));
      const committer = backendCommitter(settings.get('git.commitIdentity'));
      ctx.assertCheckout();
      await runGit([...committer, 'commit', '--quiet', '--no-verify', '-m', message], { cwd });
      return (await runGit(['rev-parse', 'HEAD'], { cwd })).stdout.trim();
    });
  }

  const doneChanges = (sha: string | null): NodeChanges => ({ commitSha: sha, finishedAt: clock.now() });

  /** A check the user skipped after it could not run (D116): not run, and it does not hold the step back. */
  const skippedResult = (command: string): CheckResult => ({
    kind: AcceptanceCheckKind.Command,
    command,
    passed: true,
    output: '',
    exitCode: null,
    timedOut: false,
    unrunnable: null,
    skipped: true,
  });
  const skippedPageCheck: CheckResult = {
    kind: AcceptanceCheckKind.Browser,
    passed: true,
    pages: [],
    output: '',
    unrunnable: null,
    skipped: true,
  };

  function requestAcceptance(node: Node): void {
    inbox.create({
      kind: InboxKind.Acceptance,
      taskId: node.taskId,
      nodeId: node.id,
      attemptId: null,
      title: node.title,
      payload: {},
    });
  }

  async function verify(nodeId: string, ctx: NodeRunContext): Promise<void> {
    const controller = new AbortController();
    verifications.set(nodeId, controller);
    try {
      const node = get(nodeId);
      if (node.result === null) throw new Error(`Node ${nodeId} is verifying without a result`);
      const results: CheckResult[] = [];
      const performance = node.result.performanceRun;
      if (
        performance !== undefined &&
        (performance.command?.passed === false ||
          performance.cases.some(({ status }) => status !== FunctionalTestStatus.Passed))
      ) {
        move(node, NodeEvent.ChecksFailed, NodeStatus.Failed, {
          retryFeedback: 'A performance behavior check did not pass',
          finishedAt: clock.now(),
        });
        return;
      }
      // Cheap checks first: a page that does not load needs no review (29 §7.2).
      const scope = ctx.performanceOptimization;
      const checks = [
        ...node.acceptance.checks,
        ...(scope === undefined || node.key === PERF_BASELINE_NODE_KEY
          ? []
          : [{ kind: AcceptanceCheckKind.DiffScope, paths: scope.paths, branch: scope.targetBranch } as const]),
      ].sort((a, b) => CHECK_KIND_ORDER.indexOf(a.kind) - CHECK_KIND_ORDER.indexOf(b.kind));
      for (const check of checks) {
        ctx.assertCheckout();
        if (check.kind === AcceptanceCheckKind.DiffScope) {
          // Compare against the part of the delivery target already included in this checkout.
          // A conflict resolution writes the target into the index before it creates the merge commit.
          const side = (await hasMergeHead(ctx.directory)) ? 'MERGE_HEAD' : 'HEAD';
          const base = await mergeBase(ctx.directory, `refs/heads/${check.branch}`, side);
          const outside = await pathsOutsideDiffScope(ctx.directory, base, check.paths);
          results.push({
            kind: check.kind,
            passed: outside.length === 0,
            outside,
            output: outside.join('\n'),
            skipped: false,
            unrunnable: null,
          });
        } else if (check.kind === AcceptanceCheckKind.Command) {
          if (check.skipped === true) {
            results.push(skippedResult(check.command));
          } else if (check.autoProject) {
            const result = await runAutomaticCheck(deps, ctx, check.command, controller.signal);
            if (result === null) return;
            results.push(result);
          } else {
            results.push(
              await acceptance.runCommand(ctx.directory, check.command, controller.signal, ctx.assertCheckout),
            );
          }
        } else if (check.kind === AcceptanceCheckKind.Browser) {
          results.push(
            check.skipped === true
              ? skippedPageCheck
              : await acceptance.runPageCheck(
                  {
                    taskId: ctx.taskId,
                    projectId: ctx.projectId,
                    nodeId,
                    pages: check.pages,
                    viewports: check.viewports,
                  },
                  controller.signal,
                ),
          );
        } else {
          const outcome = await acceptance.review(
            {
              nodeId,
              taskId: ctx.taskId,
              projectId: ctx.projectId,
              taskKey: ctx.taskKey,
              taskTitle: ctx.taskTitle,
              requirement: ctx.requirement,
              images: ctx.images,
              nodeTitle: node.title,
              instructions: node.instructions,
              resultSummary: node.result.summary,
              focus: check.focus,
              directory: ctx.directory,
              checkCommands: [
                ...(ctx.checkCommand === null ? [] : [ctx.checkCommand]),
                ...node.acceptance.checks.flatMap((c) =>
                  c.kind === AcceptanceCheckKind.Command && c.command !== PROJECT_CHECK_PLACEHOLDER ? [c.command] : [],
                ),
              ],
            },
            controller.signal,
          );
          if (outcome.interrupted) {
            const current = get(nodeId);
            if (current.status === NodeStatus.Verifying) interrupt(current);
            return;
          }
          results.push(outcome.result);
        }
        // A verify step runs every check: each decides its own checklist item (31 §2.2).
        if (controller.signal.aborted || (node.kind !== NodeKind.Verify && results.at(-1)?.passed !== true)) break;
      }
      if (!controller.signal.aborted) ctx.assertCheckout();
      await finishVerification(nodeId, results, ctx);
    } catch (error) {
      if (!(error instanceof AppError && error.code === ErrorCode.AssistantWorkspaceUnavailable)) throw error;
      const current = get(nodeId);
      if (current.status === NodeStatus.Verifying)
        move(current, NodeEvent.ChecksFailed, NodeStatus.Failed, {
          retryFeedback: error.message,
          finishedAt: clock.now(),
        });
    } finally {
      verifications.delete(nodeId);
    }
  }

  async function finishVerification(nodeId: string, results: CheckResult[], ctx: NodeRunContext): Promise<void> {
    const node = get(nodeId);
    // Cancelled (or otherwise moved on) while the checks ran.
    if (node.status !== NodeStatus.Verifying) return;
    const scope = results.find((check) => check.kind === AcceptanceCheckKind.DiffScope && !check.passed);
    if (scope !== undefined) {
      move(node, NodeEvent.ChecksFailed, NodeStatus.Failed, {
        checkResults: results,
        retryFeedback: feedbackFromChecks(results),
        finishedAt: clock.now(),
      });
      return;
    }
    if (node.kind === NodeKind.Verify) {
      await finishVerifyStep(nodeId, results, ctx);
      return;
    }
    if (results.some((r) => r.kind !== AcceptanceCheckKind.AiReview && r.unrunnable !== null)) {
      // The environment, not the model, failed: no feedback, and the attempt does not count (D116).
      move(node, NodeEvent.CheckUnrunnable, NodeStatus.Failed, {
        checkResults: results,
        attemptCount: Math.max(0, node.attemptCount - 1),
        finishedAt: clock.now(),
      });
      return;
    }
    if (!results.every((r) => r.passed)) {
      fail(node, NodeEvent.ChecksFailed, feedbackFromChecks(results), { checkResults: results });
      return;
    }
    const target = node.acceptance.manual ? NodeStatus.AwaitingAcceptance : NodeStatus.Done;
    const sha = target === NodeStatus.Done ? await commit(node, ctx) : null;
    const current = get(nodeId);
    if (current.status !== NodeStatus.Verifying) return;
    unit.transact(() => {
      move(current, NodeEvent.ChecksPassed, target, {
        checkResults: results,
        ...(target === NodeStatus.Done ? doneChanges(sha) : {}),
      });
      if (target === NodeStatus.AwaitingAcceptance) requestAcceptance(current);
    });
  }

  /**
   * A verify step's checks record conclusions and never hold it back (31 §2.2): a failing or unrunnable command is its
   * item's conclusion, and another attempt could not change the code anyway. Done without manual acceptance.
   */
  async function finishVerifyStep(nodeId: string, results: CheckResult[], ctx: NodeRunContext): Promise<void> {
    const sha = await commit(get(nodeId), ctx);
    const head = sha ?? (await runGit(['rev-parse', 'HEAD'], { cwd: ctx.directory })).stdout.trim();
    const current = get(nodeId);
    if (current.status !== NodeStatus.Verifying) return;
    unit.transact(() => {
      const done = move(current, NodeEvent.ChecksPassed, NodeStatus.Done, {
        checkResults: results,
        ...doneChanges(sha),
      });
      for (const listener of verifiedListeners) listener(done, head);
    });
  }

  function onAttemptEnded(node: Node, attempt: Attempt): void {
    if (attempt.status === AttemptStatus.Succeeded) return;
    // Cancelled with its task, or already moved on.
    if (node.status !== NodeStatus.Running && node.status !== NodeStatus.WaitingInput) return;
    const browserTest = deps.isBrowserTestTask?.(node.taskId) === true;
    if (attempt.status === AttemptStatus.Interrupted && !browserTest && !isRepositoryRunNode(node)) interrupt(node);
    else if (
      attempt.error?.code === ErrorCode.AttemptContextBudget ||
      attempt.error?.code === ErrorCode.AssistantWorkspaceUnavailable
    ) {
      move(node, NodeEvent.AttemptFailed, NodeStatus.Failed, {
        finishedAt: clock.now(),
        retryFeedback: feedbackFromAttempt(attempt.status, attempt.error),
      });
    } else {
      const submitTool = browserTest ? browserTestSubmitTool(node.kind) : McpToolName.SubmitResult;
      fail(node, NodeEvent.AttemptFailed, feedbackFromAttempt(attempt.status, attempt.error, submitTool));
    }
  }

  attempts.onSignal(({ type, attempt }) => {
    if (attempt.kind !== AttemptKind.Execute || attempt.nodeId === null) return;
    const node = get(attempt.nodeId);
    if (type === 'awaiting_input' && node.status === NodeStatus.Running) move(node, NodeEvent.InputRequested);
    else if (type === 'input_answered' && node.status === NodeStatus.WaitingInput) move(node, NodeEvent.InputAnswered);
    else if (type === 'ended') onAttemptEnded(node, attempt);
  });

  /**
   * The failing check a failed step stopped on, when its last attempt submitted a result (D116): null when the step
   * failed in its attempt.
   */
  function failedCheck(node: Node): CheckResult | null {
    if (node.status !== NodeStatus.Failed) return null;
    const last = attempts.listByNode(node.id).findLast((a) => a.kind === AttemptKind.Execute);
    if (last?.status !== AttemptStatus.Succeeded) return null;
    return node.checkResults?.find((r) => !r.passed) ?? null;
  }

  /** The failing command check a failed step stopped on (D116); null when it failed otherwise. */
  function failedCommand(node: Node): CommandCheckResult | null {
    const failed = failedCheck(node);
    return failed?.kind === AcceptanceCheckKind.Command ? failed : null;
  }

  /** Work started by a call that does not wait for it; an unexpected failure is logged with the node. */
  const inBackground = (nodeId: string, work: () => Promise<void>): void => {
    work().catch((err: unknown) => log.error({ err, nodeId }, 'node background work failed'));
  };

  /** `submit_result` (12 §6.5): records the result and moves the node to acceptance. */
  async function submitResult(attempt: AttemptDTO, input: NodeResult, ctx: NodeRunContext): Promise<ResultNext> {
    if (attempt.nodeId === null) throw new Error(`Execute attempt ${attempt.id} has no node`);
    const node = get(attempt.nodeId);
    const { checks, manual } = node.acceptance;
    const target =
      ctx.performanceOptimization !== undefined || node.kind === NodeKind.Verify || checks.length > 0
        ? NodeStatus.Verifying
        : manual
          ? NodeStatus.AwaitingAcceptance
          : NodeStatus.Done;
    transition(nodeMachine, node.status, NodeEvent.ResultSubmitted, target);
    // Commit before the node counts as done, so a dependent node never starts before the commit.
    const sha = target === NodeStatus.Done && ctx.browserCase === undefined ? await commit(node, ctx) : null;
    // 只读步骤没有自己的提交，也要记录交接依据的任务分支版本。
    const result =
      input.handoff === undefined
        ? input
        : {
            ...input,
            handoffAttemptId: attempt.id,
            handoffCommitSha: sha ?? (await runGit(['rev-parse', 'HEAD'], { cwd: ctx.directory })).stdout,
          };
    unit.transact(() => {
      attempts.markSubmitted(attempt.id);
      const current = get(node.id);
      // The previous result's checks say nothing about this one; why it failed stays in retryFeedback.
      move(current, NodeEvent.ResultSubmitted, target, {
        result,
        checkResults: null,
        ...(target === NodeStatus.Done ? doneChanges(sha) : {}),
      });
      if (target === NodeStatus.AwaitingAcceptance) requestAcceptance(current);
    });
    if (target === NodeStatus.Verifying) inBackground(node.id, () => verify(node.id, ctx));
    return target;
  }

  return {
    /** `listener` runs in the transaction that finishes a verify step, with the commit the step verified. */
    onVerified(listener: (node: Node, commitSha: string) => void): void {
      verifiedListeners.push(listener);
    },

    /** Starts the node's execute attempt; the node is running before this returns (the scheduler counts on it). */
    dispatch(nodeId: string, ctx: NodeRunContext): void {
      const node = get(nodeId);
      const performance = ctx.performanceOptimization !== undefined && isPerformanceRunNode(node.key);
      const replay = node.key === COMPARISON_REPLAY_STEP ? ctx.comparisonReplay : undefined;
      const repositoryRun = performance || replay !== undefined;
      if (repositoryRun && repositoryRunsClosing) return;
      const role = roles.get(node.roleId);
      move(node, NodeEvent.Dispatch, undefined, {
        attemptCount: node.attemptCount + 1,
        startedAt: clock.now(),
        finishedAt: null,
      });
      const test = ctx.browserCase;
      if (test !== undefined || repositoryRun) {
        const controller = new AbortController();
        const run = () =>
          attempts.runLocal(
            {
              taskId: ctx.taskId,
              projectId: ctx.projectId,
              nodeId,
              roleId: role.id,
              directory: ctx.directory,
            },
            async (attempt, attemptSignal) => {
              const signal = repositoryRun ? AbortSignal.any([attemptSignal, controller.signal]) : attemptSignal;
              const result =
                replay !== undefined
                  ? { summary: node.title, replayEvidence: await deps.runReplay(attempt, ctx, replay, signal) }
                  : test === undefined
                    ? {
                        summary: node.title,
                        performanceRun: await deps.runOptimization(attempt, ctx, node.key, signal),
                      }
                    : { summary: test.name, browserCaseReport: await deps.runBrowserCase(attempt, test, signal) };
              signal.throwIfAborted();
              await submitResult(attempt, result, ctx);
            },
          );
        inBackground(nodeId, () => {
          const pending = run();
          if (!repositoryRun) return pending;
          const settled = pending.finally(() => repositoryRuns.delete(ctx.taskId));
          repositoryRuns.set(ctx.taskId, { controller, settled });
          return settled;
        });
        return;
      }
      const scope =
        ctx.performanceOptimization === undefined
          ? ''
          : `\nAllowed changed paths (Git-relative globs): ${ctx.performanceOptimization.paths.join(', ')}`;
      const submitTool = ctx.browserTest === true ? browserTestSubmitTool(node.kind) : McpToolName.SubmitResult;
      const designContext =
        ctx.workflowKey === BuiltinWorkflowKey.DetailedDesign && node.dependsOn.length === 0
          ? deps.projectDesignContext(ctx.projectId, ctx.baseCommit)
          : '';
      const prompt = (directImages: boolean) =>
        renderTemplate(prompts[PromptName.StartExecute], {
          taskKey: ctx.taskKey,
          taskTitle: ctx.taskTitle,
          requirement: ctx.requirement(directImages),
          nodeTitle: node.title,
          // 已确认的旧测试计划仍可能引用通用提交工具。
          instructions:
            submitTool === McpToolName.BrowserSubmitReport
              ? node.instructions.replaceAll(
                  `${MCP_TOOL_PREFIX}${McpToolName.SubmitResult}`,
                  `${MCP_TOOL_PREFIX}${submitTool}`,
                )
              : node.instructions + scope,
          submitTool,
          retryFeedback: node.retryFeedback ?? EMPTY_SECTION,
          uncertaintyRule: prompts[ctx.askOnUncertainty ? PromptName.RuleAsk : PromptName.RuleAssume],
        }) + designContext;
      const start = attempts.start({
        kind: AttemptKind.Execute,
        taskId: ctx.taskId,
        projectId: ctx.projectId,
        nodeId,
        roleId: role.id,
        agent: nodeSessionAgent(ctx.workflowKey, role.baseAgent),
        directory: ctx.directory,
        ...(ctx.comparisonSnapshot === undefined ? {} : { comparisonSnapshot: ctx.comparisonSnapshot }),
        title: `${ctx.taskKey} · ${node.title}`,
        model: role.model ?? settings.get('ai.defaultModel'),
        system: role.prompt,
        ...(ctx.images.length === 0 ? {} : { images: ctx.images }),
        prompt,
        ...(ctx.browserTest === true ? { browserTestSubmit: submitTool } : {}),
        ...(ctx.functionalTest === true && isFunctionalTestNode(node.key) ? { functionalTestNode: node.key } : {}),
        // A step of a read-only role (the code review's reviewer) may run the project check like a review (D51).
        checkCommands: ctx.checkCommand === null ? [] : [ctx.checkCommand],
      });
      inBackground(nodeId, async () => {
        try {
          await start;
        } catch (err) {
          // The runtime went away between the scheduler's check and the start: dispatch again when it is back.
          if (!(err instanceof AppError && err.code === ErrorCode.OpencodeNotReady)) throw err;
          const current = get(nodeId);
          if (current.status === NodeStatus.Running) interrupt(current);
        }
      });
    },

    submitResult,

    /** Manual acceptance passed (09 §3). */
    async accept(nodeId: string, ctx: NodeRunContext, result?: NodeResult): Promise<Node> {
      const node = get(nodeId);
      transition(nodeMachine, node.status, NodeEvent.Accept);
      const sha = await commit(node, ctx);
      return unit.transact(() => {
        const current = get(nodeId);
        if (result !== undefined && current.attemptCount !== node.attemptCount)
          throw new AppError(
            ErrorCode.StateTransitionInvalid,
            'The transaction table has changed; review the latest submission',
          );
        const accepted = move(current, NodeEvent.Accept, NodeStatus.Done, {
          ...doneChanges(sha),
          ...(result === undefined ? {} : { result }),
        });
        inbox.resolveOpen({ nodeId, kind: InboxKind.Acceptance }, { accepted: true });
        return accepted;
      });
    },

    /** Manual acceptance rejected: another attempt with the user's feedback, outside the budget (09 §3). */
    reject(nodeId: string, feedback: string): Node {
      return unit.transact(() => {
        const rejected = move(get(nodeId), NodeEvent.Reject, NodeStatus.Ready, {
          retryFeedback: feedbackFromRejection(feedback),
        });
        inbox.resolveOpen({ nodeId, kind: InboxKind.Acceptance }, { accepted: false, feedback });
        return rejected;
      });
    },

    /** User retry of a failed node: a fresh budget (09 §3). */
    retry(nodeId: string, feedback?: string): Node {
      const node = get(nodeId);
      return move(node, NodeEvent.Retry, NodeStatus.Ready, {
        attemptCount: 0,
        retryFeedback: feedback === undefined ? node.retryFeedback : feedbackFromRejection(feedback),
        finishedAt: null,
      });
    },

    /**
     * The checks run again on the step's submitted result, with a fresh budget and without another attempt (D116).
     * Verification starts once the surrounding transaction commits.
     */
    recheck(nodeId: string, ctx: NodeRunContext): Node {
      const node = move(get(nodeId), NodeEvent.Recheck, NodeStatus.Verifying, {
        attemptCount: 1,
        checkResults: null,
        finishedAt: null,
      });
      unit.afterCommit(() => inBackground(nodeId, () => verify(nodeId, ctx)));
      return node;
    },

    failedCommand,
    failedDiffScope(node: Node) {
      const check = failedCheck(node);
      return check?.kind === AcceptanceCheckKind.DiffScope ? check : null;
    },

    /** The check a failed step stopped on because the environment could not run it (D116, 29 §7.4). */
    unrunnableCheck(node: Node): UnrunnableCheck | null {
      const check = failedCheck(node);
      if (check === null || check.kind === AcceptanceCheckKind.AiReview || check.unrunnable === null) return null;
      return check.kind === AcceptanceCheckKind.Command
        ? { kind: check.kind, command: check.command, ...check.unrunnable }
        : { kind: check.kind, ...check.unrunnable };
    },

    async stopRepositoryRuns(taskId?: string): Promise<void> {
      if (taskId === undefined) repositoryRunsClosing = true;
      const active = [...repositoryRuns].filter(([id]) => taskId === undefined || id === taskId);
      for (const [, { controller }] of active) controller.abort();
      await Promise.all(active.map(([, { settled }]) => settled));
    },

    stopVerification(nodeId: string): void {
      verifications.get(nodeId)?.abort();
    },

    /**
     * Startup, after attempts were recovered: a node still running or verifying lost its work with the previous run
     * and starts over; one waiting for an answer keeps waiting (09 §3).
     */
    recover(): void {
      for (const node of repo.listByStatus([NodeStatus.Running, NodeStatus.WaitingInput, NodeStatus.Verifying])) {
        const working = attempts
          .listByNode(node.id)
          .some((a) => a.kind === AttemptKind.Execute && a.status === AttemptStatus.Running);
        if (node.status === NodeStatus.Verifying || !working) {
          if (isRepositoryRunNode(node))
            fail(
              node,
              node.status === NodeStatus.Verifying ? NodeEvent.ChecksFailed : NodeEvent.AttemptFailed,
              feedbackFromAttempt(AttemptStatus.Interrupted, null),
            );
          else if (node.status !== NodeStatus.Verifying && deps.isBrowserTestTask?.(node.taskId) === true)
            fail(node, NodeEvent.AttemptFailed, feedbackFromAttempt(AttemptStatus.Interrupted, null));
          else interrupt(node);
        }
      }
    },
  };
}
