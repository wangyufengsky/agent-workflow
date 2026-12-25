import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createFunctionalTestTemplate, PromptName, renderTemplate } from '@aw/builtin';
import {
  ACTIVE_ATTEMPT_STATUSES,
  AppError,
  AttachmentOwnerKind,
  type AttemptDTO,
  AttemptKind,
  AttemptStatus,
  BROWSER_TEST_WORKFLOW_KEY,
  type BrowserCase,
  type ComparisonReplay,
  type CreateTaskRequest,
  EDITABLE_NODE_STATUSES,
  ErrorCode,
  type ErrorInfo,
  FailureAction,
  FUNCTIONAL_TEST_WORKFLOW_KEY,
  InboxKind,
  InboxStatus,
  isFrontendWorkflow,
  keepsReviewSteps,
  lockedChanges,
  NodeStatus,
  PERF_DIAGNOSE_WORKFLOW_KEY,
  PERF_OPTIMIZE_WORKFLOW_KEY,
  type PerformanceOptimization,
  PLAN_PROBLEM_HINT,
  type PlanDTO,
  type PlanGraph,
  PlanSource,
  type ProjectDTO,
  planEditRules,
  type SubmitPlanInput,
  SYSTEM_COMPARE_WORKFLOW_KEY,
  TASK_KEY_PREFIX,
  TASK_TITLE_MAX_CHARS,
  TaskEvent,
  TaskFailedPhase,
  TaskStatus,
  validatePlanGraph,
  type WorkflowDTO,
  WorkflowKind,
  WorkflowPlanning,
  WorkflowProblemCode,
  WorktreeStatus,
} from '@aw/shared';
import { branchExists, hasMergeHead, resolveCommit } from '../git/index.ts';
import type { Node } from '../nodes/index.ts';
import { SessionPurpose } from '../opencode/index.ts';
import { planGraphFromSubmission, validateSubmission } from '../plans/index.ts';
import type { Worktree } from '../worktrees/index.ts';
import { mergeIntoWorktree } from './tasks.changes.ts';
import { requiresVersionReviewDiff } from './tasks.code-review.ts';
import { assertComparisonStepsKept, comparisonPlan } from './tasks.comparison.ts';
import { collectPerformanceMetrics } from './tasks.performance.ts';
import type { Task } from './tasks.repo.ts';
import type { TaskState, TasksServiceDeps } from './tasks.state.ts';

/** The project check a read-only session may run without asking, if the project has one. */
const checkCommandsOf = (checkCommand: string | null): string[] => (checkCommand === null ? [] : [checkCommand]);

const firstLine = (text: string) => text.trim().split('\n')[0]?.trim() ?? '';

/** Where a retry continues for each failed phase (09 §2). */
const RETRY_TARGET = {
  [TaskFailedPhase.Preparing]: TaskStatus.Preparing,
  [TaskFailedPhase.Planning]: TaskStatus.Planning,
  [TaskFailedPhase.Running]: TaskStatus.Running,
  [TaskFailedPhase.Merging]: TaskStatus.Review,
} as const satisfies Record<TaskFailedPhase, TaskStatus>;

function assertTestTarget(input: Pick<CreateTaskRequest, 'browserTest' | 'functionalTest'>): void {
  const target = input.browserTest?.target ?? input.functionalTest?.target;
  if (target !== undefined && !target.startsWith('/') && !URL.canParse(target)) {
    throw new AppError(ErrorCode.ValidationFailed, 'Invalid test target', {
      issues: [
        {
          path: [input.functionalTest === undefined ? 'browserTest' : 'functionalTest', 'target'],
          message: 'Use a valid HTTP(S) address or project preview path',
        },
      ],
    });
  }
}

/**
 * The task lifecycle (09 §2): create → prepare the worktree → plan (AI or template) → run nodes → review; plus
 * cancelling and retrying. Node dispatch and the derived task events belong to the scheduler.
 */
export function createTaskLifecycle(deps: TasksServiceDeps, state: TaskState) {
  const {
    unit,
    clock,
    log,
    settings,
    prompts,
    projects,
    workflows,
    roles,
    worktrees,
    plans,
    nodes,
    attempts,
    inbox,
    locks,
  } = deps;
  const { repo, get, move, fail } = state;
  const preparations = new Map<string, { controller: AbortController | undefined; settled: Promise<void> }>();
  let performanceClosing = false;

  /** Work started by a call that does not wait for it; an unexpected failure is logged with the task. */
  const inBackground = (taskId: string, work: () => Promise<void>): void => {
    work().catch((err: unknown) => log.error({ err, taskId }, 'task background work failed'));
  };

  const withInitialVerification = (task: Task, workflow: WorkflowDTO, graph: PlanGraph) =>
    isFrontendWorkflow(workflow) ? graph : state.verify.withVerifyStep(task.id, graph);

  const materializeInput = (task: Task, plan: PlanDTO, workflow: WorkflowDTO) => ({
    taskId: task.id,
    planId: plan.id,
    // The checklist may have changed since the plan was drafted (31 §2.1).
    graph: withInitialVerification(task, workflow, plan.graph),
    ...state.acceptanceProject(task),
    defaultAcceptance: workflow.definition.defaultAcceptance,
    acceptEachNode: task.checkpoints.accept_each_node,
  });

  /** Confirms a plan version and creates its nodes; the scheduler dispatches them once this commits. */
  function confirmAndMaterialize(task: Task, plan: PlanDTO, workflow: WorkflowDTO): void {
    plans.confirm(plan.id);
    repo.update(task.id, { currentPlanId: plan.id, updatedAt: clock.now() });
    nodes.materialize(materializeInput(task, plan, workflow));
  }

  /** A paused task's plan may change only steps that have not started (09 §2); NODE_NOT_EDITABLE otherwise. */
  function assertReportStepsKept(task: Task, workflow: WorkflowDTO, graph: PlanGraph): void {
    assertComparisonStepsKept(workflow, graph, task.comparisonReplay);
    if (!requiresVersionReviewDiff(workflow)) return;
    // 已确认计划包含后续追加的返工。待确认草稿本身不能充当判断它是否完整的依据。
    const original = plans.confirmed(task.id)?.graph ?? workflow.definition.template;
    if (!original || !keepsReviewSteps(original, graph))
      throw new AppError(ErrorCode.NodeNotEditable, 'Keep the version review and its revisions in order');
  }

  function assertStartedStepsKept(task: Task, graph: PlanGraph): void {
    const confirmed = plans.confirmed(task.id);
    if (confirmed === undefined) throw new Error(`Paused task ${task.key} has no confirmed plan`);
    const locked = new Set(
      nodes
        .listByTask(task.id)
        .filter((n) => !EDITABLE_NODE_STATUSES.includes(n.status))
        .map((n) => n.key),
    );
    const changed = lockedChanges(confirmed.graph, graph, locked);
    if (changed.length > 0) {
      throw new AppError(ErrorCode.NodeNotEditable, 'Steps that have started cannot be changed', { nodes: changed });
    }
  }

  function requestPlanReview(task: Task, plan: PlanDTO): void {
    inbox.create({
      kind: InboxKind.Plan,
      taskId: task.id,
      nodeId: null,
      attemptId: null,
      title: task.title,
      payload: { planId: plan.id, version: plan.version },
    });
  }

  /** The worktree exists: plan with AI, or use the workflow's template (09 §2 `workspace_ready`). */
  function workspaceReady(task: Task, worktree: Worktree): void {
    const workflow = workflows.get(task.workflowId);
    const git = { baseCommit: worktree.baseCommit, branch: worktree.branch };
    if (workflow.planning === WorkflowPlanning.Ai) {
      // The scheduler starts the planning attempt once this commits.
      move(task, TaskEvent.WorkspaceReady, TaskStatus.Planning, git);
      return;
    }
    let template =
      task.functionalTest === null
        ? comparisonPlan(workflow, task.comparisonReplay)
        : createFunctionalTestTemplate(task.functionalTest.caseAttachmentIds.length > 0);
    if (template && task.functionalTest && task.testStartCommit) {
      // 复测在建任务的事务内已经绑定所选用例及版本，从环境准备开始。
      const [initial, ...remaining] = template.nodes;
      template = {
        nodes: remaining.map((node) => ({ ...node, dependsOn: node.dependsOn.filter((key) => key !== initial?.key) })),
      };
    }
    if (template === undefined) {
      throw new AppError(ErrorCode.WorkflowDefinitionInvalid, `Fixed workflow ${workflow.key} has no template`, {
        problems: [
          {
            code: WorkflowProblemCode.MissingTemplate,
            field: 'template',
            message: 'A fixed workflow needs a template',
          },
        ],
      });
    }
    const confirmFirst = task.checkpoints.confirm_plan;
    unit.transact(() => {
      const ready = move(
        task,
        TaskEvent.WorkspaceReady,
        confirmFirst ? TaskStatus.PlanReview : TaskStatus.Running,
        git,
      );
      const plan = plans.createDraft({
        taskId: task.id,
        source: PlanSource.Template,
        graph: withInitialVerification(task, workflow, template),
        summary: null,
        assumptions: [],
        feedback: null,
        createdByAttemptId: null,
      });
      if (confirmFirst) requestPlanReview(ready, plan);
      else confirmAndMaterialize(ready, plan, workflow);
    });
  }

  async function resolveComparison(task: Task, repoPath: string) {
    if (task.oldProjectId === null) return {};
    const oldProject = projects.getRepository(task.oldProjectId);
    const { oldRef, baseCommit, oldCommit } = task;
    if (baseCommit !== null && oldCommit !== null) {
      return { startPoint: baseCommit, snapshot: { repoPath: oldProject.repoPath, commit: oldCommit } };
    }
    if (oldRef === null) {
      throw new AppError(ErrorCode.StateTransitionInvalid, 'Comparison task is missing its old ref', {
        taskId: task.id,
      });
    }
    const [newSha, oldSha] = await Promise.all([
      task.baseCommit ?? resolveCommit(repoPath, task.baseBranch),
      resolveCommit(oldProject.repoPath, oldRef),
    ]);
    if (get(task.id).status === TaskStatus.Preparing) {
      repo.update(task.id, { baseCommit: newSha, oldCommit: oldSha, updatedAt: clock.now() });
    }
    return { startPoint: newSha, snapshot: { repoPath: oldProject.repoPath, commit: oldSha } };
  }

  async function preparePerformance(
    task: Task,
    worktree: Worktree,
    command: string | null,
    recovering: boolean,
    signal: AbortSignal,
  ) {
    const owner = { kind: AttachmentOwnerKind.TaskInput, id: task.id };
    if (deps.attachments.listByOwner(owner).length > 0) return;
    if (command === null) {
      throw new AppError(ErrorCode.PerformanceDiagnosisFailed, 'Attach evidence or configure a performance command');
    }
    const output = await collectPerformanceMetrics(
      join(deps.dataDir, 'runs', task.id),
      { directory: worktree.path, assertCheckout: () => worktrees.assertCurrentCheckout(worktree) },
      worktree.baseCommit,
      command,
      signal,
      deps.env,
      recovering,
    );
    signal.throwIfAborted();
    const bytes = Buffer.from(output);
    const attachment = await deps.attachments.upload('metrics.json', Readable.from([bytes]), bytes.length);
    signal.throwIfAborted();
    unit.transact(() => deps.attachments.bind(owner, [attachment.id], task.projectId));
  }

  /** `preparing`: branch and worktree (09 §6), then the next phase. Also resumes a preparation cut short. */
  async function prepare(taskId: string, recovering: boolean, performanceSignal?: AbortSignal): Promise<void> {
    const task = get(taskId);
    let project: ProjectDTO;
    let worktree: Worktree;
    try {
      project = projects.getRepository(task.projectId);
      const comparison = await resolveComparison(task, project.repoPath);
      performanceSignal?.throwIfAborted();
      if (get(taskId).status !== TaskStatus.Preparing) return;
      const existing = worktrees.findByTask(taskId);
      const recovered =
        existing === undefined ? undefined : await worktrees.recoverPreparation(existing, project.repoPath);
      worktree =
        recovered ??
        (await worktrees.create({
          taskId,
          taskKey: task.key,
          title: task.title,
          projectId: project.id,
          projectSlug: project.slug,
          repoPath: project.repoPath,
          baseBranch: task.baseBranch,
          ...(task.baseCommit === null ? {} : { startPoint: task.baseCommit }),
          ...(task.mergeSource === null ? {} : { startPoint: task.mergeSource }),
          ...(task.functionalTest?.compoundLaunch
            ? { startPoint: task.functionalTest.compoundLaunch.baseline }
            : task.functionalTest?.moduleLaunch
              ? { startPoint: task.functionalTest.moduleLaunch.baseline }
              : {}),
          ...(task.testStartCommit === null ? {} : { startPoint: task.testStartCommit }),
          ...comparison,
        }));
      // 检出期间取消的任务由取消请求统一收尾，不能再开始诊断或合并。
      if (get(taskId).status !== TaskStatus.Preparing) return;
      worktrees.assertCurrentCheckout(worktree);
      if (performanceSignal !== undefined) {
        performanceSignal.throwIfAborted();
        await preparePerformance(task, worktree, project.perfCommand, recovering, performanceSignal);
        performanceSignal.throwIfAborted();
      }
      // A merge task starts at its source with the base branch merged in, conflicts left for its step (27 §3.6). A
      // preparation resumed after a restart may find the merge already under way.
      if (task.mergeSource !== null && !(await hasMergeHead(worktree.path))) {
        await mergeIntoWorktree(
          locks,
          {
            repoPath: project.repoPath,
            directory: worktree.path,
            assertCheckout: () => worktrees.assertCurrentCheckout(worktree),
          },
          task.mergeTargetCommit ?? task.baseBranch,
        );
      }
      worktrees.assertCurrentCheckout(worktree);
    } catch (err) {
      if (!(err instanceof AppError)) throw err;
      const current = get(taskId);
      if (current.status === TaskStatus.Preparing) fail(current, TaskFailedPhase.Preparing, err.toInfo());
      return;
    }
    const current = get(taskId);
    if (current.status === TaskStatus.Preparing) workspaceReady(current, worktree);
  }

  async function removeCancelledWorktree(task: Task, keepBranch: boolean): Promise<void> {
    const taskId = task.id;
    const worktree = worktrees.findByTask(taskId);
    if (worktree?.status === WorktreeStatus.Ready) {
      try {
        await attempts.waitForEndCommands(taskId);
        const { repoPath } = projects.getRepository(task.projectId);
        await worktrees.remove(worktree, { repoPath, deleteBranch: !keepBranch });
      } catch (err) {
        // The task is cancelled either way; the failure stays on the worktree (status error) for the Git console.
        if (!(err instanceof AppError)) throw err;
        log.warn({ err, taskId }, 'worktree removal failed');
      }
    }
  }

  function shutdownReason(): AppError {
    return new AppError(ErrorCode.PerformanceDiagnosisFailed, 'Performance diagnosis interrupted by app shutdown');
  }

  function schedulePreparation(taskId: string, recovering = false): void {
    const task = get(taskId);
    const performance = task.workflowKey === PERF_DIAGNOSE_WORKFLOW_KEY;
    if (performance && performanceClosing) {
      fail(task, TaskFailedPhase.Preparing, shutdownReason().toInfo());
      return;
    }
    const controller = performance ? new AbortController() : undefined;
    const settled = prepare(taskId, recovering, controller?.signal).finally(() => {
      preparations.delete(taskId);
    });
    preparations.set(taskId, { controller, settled });
    inBackground(taskId, () => settled);
  }

  function start(taskId: string): void {
    move(get(taskId), TaskEvent.Start, undefined, { startedAt: clock.now() });
    schedulePreparation(taskId);
  }

  /** The planner's feedback for the next draft: a re-planning request made since the newest plan version, if any. */
  function pendingReplanFeedback(taskId: string): string | null {
    const [latest] = inbox.list({ taskId, kind: InboxKind.Plan }, InboxStatus.Resolved);
    if (latest?.kind !== InboxKind.Plan || latest.response === null || !('replanFeedback' in latest.response)) {
      return null;
    }
    const newest = plans.latest(taskId);
    // The draft under review may be the user's edit of the item's version (M5-01), so compare times, not versions.
    return newest !== undefined && latest.resolvedAt !== null && latest.resolvedAt >= newest.createdAt
      ? latest.response.replanFeedback
      : null;
  }

  // A planning attempt that ends without a plan fails the planning phase; an interrupted one is restarted by the
  // scheduler once the runtime is back.
  attempts.onSignal(({ type, attempt }) => {
    if (type !== 'ended' || attempt.kind !== AttemptKind.Plan || attempt.taskId === null) return;
    if (attempt.status === AttemptStatus.Succeeded || attempt.status === AttemptStatus.Interrupted) return;
    const task = get(attempt.taskId);
    if (task.status !== TaskStatus.Planning) return;
    const error: ErrorInfo = attempt.error ?? {
      code: ErrorCode.AttemptNoResult,
      message: 'The planning session was stopped',
    };
    fail(task, TaskFailedPhase.Planning, error);
  });

  return {
    prepare,

    /** What creating a task needs (11 §5.1): its project, workflow and base branch exist; resolves the branch. */
    async checkCreate(
      input: Pick<
        CreateTaskRequest,
        'projectId' | 'workflowId' | 'baseBranch' | 'browserTest' | 'functionalTest' | 'comparison'
      >,
    ): Promise<string> {
      assertTestTarget(input);
      const project = projects.getRepository(input.projectId);
      // System workflows are started by the app only (27 §3.6).
      const workflow = workflows.get(input.workflowId);
      if (workflow.kind === WorkflowKind.System) {
        throw new AppError(ErrorCode.WorkflowNotFound, `Workflow ${input.workflowId} not found`, {
          id: input.workflowId,
        });
      }
      const baseBranch = input.baseBranch ?? project.defaultBranch;
      if ((workflow.key === SYSTEM_COMPARE_WORKFLOW_KEY) !== (input.comparison !== undefined)) {
        throw new AppError(ErrorCode.ValidationFailed, 'A comparison task needs an old project');
      }
      if (input.comparison !== undefined) {
        const oldProject = projects.getRepository(input.comparison.oldProjectId);
        if (oldProject.id === project.id) {
          throw new AppError(ErrorCode.ValidationFailed, 'A comparison task needs two different projects');
        }
        return baseBranch;
      }
      if (!(await branchExists(project.repoPath, baseBranch))) {
        throw new AppError(ErrorCode.GitBaseBranchNotFound, 'Base branch does not exist', { branch: baseBranch });
      }
      return baseBranch;
    },

    /** Inserts a draft task whose project, workflow and base branch `checkCreate` accepted; returns its id. */
    insertDraft(
      input: Omit<CreateTaskRequest, 'start' | 'performanceOptimization'> & {
        performanceOptimization?: PerformanceOptimization;
        comparisonReplay?: ComparisonReplay;
        baseBranch: string;
        browserCase?: BrowserCase;
        transfer?: { baseCommit: string; skills: import('@aw/shared').SkillSnapshot[] };
        testStartCommit?: string;
        merge?: { sourceCommit: string; targetCommit: string };
        initialRequirementIds?: boolean;
      },
    ): string {
      const workflow = workflows.get(input.workflowId);
      if (workflow.key === PERF_DIAGNOSE_WORKFLOW_KEY) {
        const hasAttachments = input.attachmentIds !== undefined && input.attachmentIds.length > 0;
        if (!hasAttachments && projects.getRecord(input.projectId).perfCommand === null) {
          throw new AppError(
            ErrorCode.PerformanceDiagnosisFailed,
            'Attach evidence or configure a performance command',
          );
        }
      }
      if ((workflow.key === PERF_OPTIMIZE_WORKFLOW_KEY) !== (input.performanceOptimization !== undefined))
        throw new AppError(ErrorCode.ValidationFailed, 'Performance optimization requires an explicit task scope');
      if ((workflow.key === BROWSER_TEST_WORKFLOW_KEY) !== (input.browserTest !== undefined)) {
        throw new AppError(ErrorCode.ValidationFailed, 'The browser test needs an explicit target and write scope');
      }
      if ((workflow.key === FUNCTIONAL_TEST_WORKFLOW_KEY) !== (input.functionalTest !== undefined)) {
        throw new AppError(ErrorCode.ValidationFailed, 'The functional test needs a target and a write scope');
      }
      if (input.functionalTest !== undefined && (input.requirements?.length ?? 0) > 0) {
        throw new AppError(
          ErrorCode.ValidationFailed,
          'Put functional acceptance criteria in the test requirement or case source',
        );
      }
      if (input.functionalTest?.caseAttachmentIds.some((id) => !input.attachmentIds?.includes(id))) {
        throw new AppError(ErrorCode.ValidationFailed, 'Case files must be attached to this task');
      }
      assertTestTarget(input);
      // Request > workflow definition > setting (11 §5.1); fixed for the task's lifetime.
      const checkpoints = {
        confirm_plan: input.checkpoints?.confirm_plan ?? workflow.definition.checkpoints.confirm_plan,
        accept_each_node: input.checkpoints?.accept_each_node ?? workflow.definition.checkpoints.accept_each_node,
        ask_on_uncertainty: input.checkpoints?.ask_on_uncertainty ?? settings.get('ai.askOnUncertainty'),
      };
      const oldProject = input.comparison === undefined ? null : projects.getRecord(input.comparison.oldProjectId);
      const id = randomUUID();
      const now = clock.now();
      unit.transact(() => {
        repo.insert(
          {
            id,
            projectId: input.projectId,
            workflowId: workflow.id,
            ...(input.permissionMode === undefined ? {} : { permissionMode: input.permissionMode }),
            title: input.title ?? firstLine(input.requirement).slice(0, TASK_TITLE_MAX_CHARS),
            requirement: input.requirement,
            browserTest: input.browserTest ?? null,
            functionalTest: input.functionalTest ?? null,
            performanceOptimization: input.performanceOptimization ?? null,
            testStartCommit: input.testStartCommit ?? null,
            comparisonReplay: input.comparisonReplay ?? null,
            browserCase: input.browserCase ?? null,
            ...(input.transfer && { baseCommit: input.transfer.baseCommit }),
            skills: input.transfer?.skills ?? deps.skills.forWorkflow(input.projectId, workflow.key),
            status: TaskStatus.Draft,
            baseBranch: input.baseBranch,
            ...(oldProject === null
              ? {}
              : { oldProjectId: oldProject.id, oldRef: input.comparison?.oldRef ?? oldProject.defaultBranch }),
            mergeSource: input.merge?.sourceCommit ?? null,
            mergeTargetCommit: input.merge?.targetCommit ?? null,
            checkpoints,
            createdAt: now,
            updatedAt: now,
          },
          TASK_KEY_PREFIX,
        );
        if (input.attachmentIds !== undefined) {
          deps.attachments.bind({ kind: AttachmentOwnerKind.TaskInput, id }, input.attachmentIds, input.projectId);
        }
        if (input.requirements !== undefined)
          deps.requirements.save(id, input.requirements, input.initialRequirementIds === true);
      });
      log.info({ taskId: id, workflow: workflow.key }, 'task created');
      state.publish(id);
      return id;
    },

    start,

    /** Starts the planning attempt of a task in `planning` (called by the scheduler). */
    startPlanning(taskId: string): void {
      const task = get(taskId);
      const workflow = workflows.get(task.workflowId);
      const { plannerRole } = workflow.definition;
      if (plannerRole === undefined) {
        throw new AppError(ErrorCode.WorkflowDefinitionInvalid, `Workflow ${workflow.key} has no planner role`, {
          problems: [
            {
              code: WorkflowProblemCode.MissingPlanner,
              field: 'plannerRole',
              message: 'An AI-planned workflow needs a planner role',
            },
          ],
        });
      }
      const planner = roles.getByKey(plannerRole);
      const context = state.scheduledContext(task);
      if (!context) return;
      const { directory } = context;
      const images = state.imageSources(task);
      const start = attempts.start({
        kind: AttemptKind.Plan,
        taskId,
        projectId: task.projectId,
        nodeId: null,
        roleId: planner.id,
        agent: planner.baseAgent,
        directory,
        title: `${task.key} · ${task.title}`,
        model: planner.model ?? settings.get('ai.defaultModel'),
        system: planner.prompt,
        checkCommands: checkCommandsOf(projects.getRecord(task.projectId).checkCommand),
        ...(images.length === 0 ? {} : { images }),
        prompt: (directImages) =>
          renderTemplate(prompts[PromptName.StartPlan], {
            taskKey: task.key,
            taskTitle: task.title,
            workflowName: workflow.name,
            requirement: state.promptRequirement(task, directImages),
            uncertaintyRule: prompts[task.checkpoints.ask_on_uncertainty ? PromptName.RuleAsk : PromptName.RuleAssume],
          }),
      });
      inBackground(taskId, async () => {
        try {
          await start;
        } catch (err) {
          // The runtime went away: the scheduler starts planning again when it is back.
          if (!(err instanceof AppError && err.code === ErrorCode.OpencodeNotReady)) throw err;
        }
      });
    },

    /** `submit_plan` (12 §6.4): a valid plan becomes a draft version; it runs at once unless it must be confirmed. */
    submitPlan(attempt: AttemptDTO, input: SubmitPlanInput): { version: number; accepted: true } {
      if (attempt.taskId === null) throw new Error(`Plan attempt ${attempt.id} has no task`);
      const task = get(attempt.taskId);
      const workflow = workflows.get(task.workflowId);
      const problems = validateSubmission(input, workflow.definition);
      if (problems.length > 0) {
        throw new AppError(ErrorCode.PlanInvalid, 'Plan graph is invalid', {
          problems: problems.map((p) => ({ ...p, hint: PLAN_PROBLEM_HINT[p.code] })),
        });
      }
      const confirmFirst = task.checkpoints.confirm_plan;
      return unit.transact(() => {
        const plan = plans.createDraft({
          taskId: task.id,
          source: PlanSource.Ai,
          graph: state.verify.withVerifyStep(task.id, planGraphFromSubmission(input, workflow.definition)),
          summary: input.summary,
          assumptions: input.assumptions ?? [],
          feedback: pendingReplanFeedback(task.id),
          createdByAttemptId: attempt.id,
        });
        attempts.markSubmitted(attempt.id);
        const next = move(task, TaskEvent.PlanSubmitted, confirmFirst ? TaskStatus.PlanReview : TaskStatus.Running);
        if (confirmFirst) requestPlanReview(next, plan);
        else confirmAndMaterialize(next, plan, workflow);
        return { version: plan.version, accepted: true as const };
      });
    },

    /**
     * The user confirms the plan waiting for review, or applies the adjusted plan of a paused task, which stays
     * paused until resumed (11 §6).
     */
    confirmPlan(taskId: string, version: number): void {
      const task = get(taskId);
      const draft = plans.draft(taskId);
      if (draft === undefined || draft.version !== version) {
        throw new AppError(ErrorCode.PlanVersionConflict, `Version ${version} is not the plan waiting for review`, {
          version,
          draft: draft?.version ?? null,
        });
      }
      const workflow = workflows.get(task.workflowId);
      assertReportStepsKept(task, workflow, draft.graph);
      if (task.status === TaskStatus.Paused) {
        // Steps may have started finishing since the draft was saved; check again against what runs now.
        assertStartedStepsKept(task, draft.graph);
        unit.transact(() => {
          plans.confirm(draft.id);
          repo.update(task.id, { currentPlanId: draft.id, updatedAt: clock.now() });
          nodes.rematerialize(materializeInput(task, draft, workflow));
        });
        state.publish(taskId);
        return;
      }
      unit.transact(() => {
        const running = move(task, TaskEvent.PlanConfirmed);
        confirmAndMaterialize(running, draft, workflow);
        inbox.resolveOpen({ taskId, kind: InboxKind.Plan }, { confirmed: true });
      });
    },

    /**
     * A user-edited plan (11 §6 `PUT plan/draft`) becomes a new draft version: any change while it waits for review,
     * only steps that have not started while the task is paused.
     */
    saveDraft(taskId: string, baseVersion: number, graph: PlanGraph): PlanDTO {
      const task = get(taskId);
      if (task.functionalTest !== null) {
        throw new AppError(ErrorCode.NodeNotEditable, 'The functional testing plan has fixed test phases');
      }
      if (task.performanceOptimization !== null)
        throw new AppError(ErrorCode.NodeNotEditable, 'The performance optimization plan has fixed phases');
      if (task.status !== TaskStatus.PlanReview && task.status !== TaskStatus.Paused) {
        throw new AppError(ErrorCode.StateTransitionInvalid, `The plan of task ${task.key} cannot be edited now`, {
          entity: 'task',
          from: task.status,
          event: 'edit_plan',
        });
      }
      const latest = plans.latest(taskId);
      if (latest === undefined || latest.version !== baseVersion) {
        throw new AppError(ErrorCode.PlanVersionConflict, `Version ${baseVersion} is not the latest plan`, {
          baseVersion,
          latest: latest?.version ?? null,
        });
      }
      if (task.status === TaskStatus.Paused) assertStartedStepsKept(task, graph);
      const workflow = workflows.get(task.workflowId);
      assertReportStepsKept(task, workflow, graph);
      const problems = validatePlanGraph(graph, planEditRules(workflow.definition, latest.graph));
      if (problems.length > 0) throw new AppError(ErrorCode.PlanInvalid, 'Plan graph is invalid', { problems });
      return plans.createDraft({
        taskId,
        source: PlanSource.User,
        // A user who removed the verify step gets it back: it is not theirs to drop (31 §2.2).
        graph: state.verify.withVerifyStep(taskId, graph),
        summary: latest.summary,
        assumptions: latest.assumptions,
        feedback: null,
        createdByAttemptId: null,
      });
    },

    /** Stops dispatching new steps; steps at work finish (09 §2 `paused`). */
    pause(taskId: string): void {
      move(get(taskId), TaskEvent.Pause);
    },

    /** Dispatching continues; an adjustment that was saved but not applied is dropped. */
    resume(taskId: string): void {
      const task = get(taskId);
      unit.transact(() => {
        move(task, TaskEvent.Resume);
        const draft = plans.draft(taskId);
        if (draft !== undefined) plans.discard(draft.id);
      });
    },

    /** The planner revises its plan in the same session with the user's feedback (12 §4.3). */
    replan(taskId: string, feedback: string): void {
      const task = get(taskId);
      const workflow = workflows.get(task.workflowId);
      const previous = attempts.latestPlanAttempt(taskId);
      if (workflow.planning !== WorkflowPlanning.Ai || previous === undefined) {
        throw new AppError(ErrorCode.ValidationFailed, 'Only plans made by the AI planner can be re-planned', {
          workflow: workflow.key,
        });
      }
      if (!attempts.isReady()) throw new AppError(ErrorCode.OpencodeNotReady, 'opencode is not ready');
      const roleId = attempts.roleIdOf(previous.id);
      if (roleId === null) throw new Error(`Plan attempt ${previous.id} has no role`);
      const planner = roles.get(roleId);
      unit.transact(() => {
        inbox.resolveOpen({ taskId, kind: InboxKind.Plan }, { replanFeedback: feedback });
        move(task, TaskEvent.ReplanRequested);
      });
      // Synchronous up to the attempt record, so the scheduler sees planning already under way.
      const continued = attempts.dispatchObjectAttempt({
        purpose: SessionPurpose.PlanningRevision,
        previousId: previous.id,
        followUp: () => ({
          prompt: renderTemplate(prompts[PromptName.Replan], { feedback }),
          agent: planner.baseAgent,
          system: planner.prompt,
        }),
      });
      inBackground(taskId, async () => {
        await continued;
      });
    },

    /** Cancel (09 §2): stop sessions, cancel nodes, close items, remove the worktree. */
    async cancel(taskId: string, keepBranch: boolean): Promise<void> {
      const task = get(taskId);
      unit.transact(() => {
        move(task, TaskEvent.Cancel, undefined, { finishedAt: clock.now() });
        nodes.cancelAll(taskId);
        inbox.dismissOpen({ taskId });
      });
      for (const attempt of attempts.listActive(taskId)) {
        // An attempt may end on its own while earlier ones are being aborted.
        const { status } = attempts.get(attempt.id);
        if (ACTIVE_ATTEMPT_STATUSES.includes(status)) await attempts.abort(attempt.id);
      }
      const preparation = preparations.get(taskId);
      if (preparation?.controller) {
        preparation.controller.abort(
          new AppError(ErrorCode.PerformanceDiagnosisFailed, 'Performance diagnosis cancelled'),
        );
        await preparation.settled;
      } else if (preparation && task.status === TaskStatus.Preparing) {
        // Git 钩子可能仍在等待。立即返回取消结果，待本次准备结束后仅按这次取消的选项清理一次。
        inBackground(taskId, async () => {
          await preparation.settled;
          await removeCancelledWorktree(task, keepBranch);
        });
        return;
      }
      await removeCancelledWorktree(task, keepBranch);
    },

    /**
     * Continue a failed task from its failed phase (09 §2); failed nodes get a fresh budget. The failed nodes `recheck`
     * picks have their submitted result checked again instead of another attempt: by default, those whose check
     * command could not run (D116).
     */
    /** `feedback` is the user's note for the failed steps' next attempt (D118). */
    retry(
      taskId: string,
      {
        recheck = (node) => nodes.unrunnableCheck(node) !== null || nodes.failedDiffScope(node) !== null,
        feedback,
      }: { recheck?: (node: Node) => boolean; feedback?: string | undefined } = {},
    ): void {
      const task = get(taskId);
      if (task.failedPhase === null) throw new Error(`Failed task ${taskId} has no failed phase`);
      const target = RETRY_TARGET[task.failedPhase];
      unit.transact(() => {
        const retried = move(task, TaskEvent.Retry, target, { failedPhase: null, failure: null, finishedAt: null });
        if (target === TaskStatus.Running) {
          for (const node of nodes.listByTask(taskId).filter((n) => n.status === NodeStatus.Failed)) {
            if (recheck(node)) nodes.recheck(node.id, state.runContext(retried));
            else nodes.retry(node.id, feedback);
          }
        }
        inbox.resolveOpen({ taskId, kind: InboxKind.Failure }, { action: FailureAction.Retry });
      });
      if (target === TaskStatus.Preparing) schedulePreparation(taskId);
    },

    async stopPerformancePreparations(): Promise<void> {
      performanceClosing = true;
      // 关闭时也要等尚在创建工作树的诊断，防止关闭数据库之后启动压测。
      const active = [...preparations.values()].filter(({ controller }) => controller !== undefined);
      for (const { controller } of active) controller?.abort(shutdownReason());
      for (const result of await Promise.allSettled(active.map(({ settled }) => settled))) {
        if (result.status === 'rejected') throw result.reason;
      }
    },

    /** Startup: preparations cut short by the previous run continue (planning restarts through the scheduler). */
    recover(): void {
      for (const task of repo.list({ statuses: [TaskStatus.Preparing] })) schedulePreparation(task.id, true);
    },
  };
}
export type TaskLifecycle = ReturnType<typeof createTaskLifecycle>;
