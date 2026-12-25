import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Prompts } from '@aw/builtin';
import {
  AppError,
  ARTIFACT_WORKFLOW_KEY,
  ATTENTION_INBOX_KINDS,
  type AttachmentDTO,
  AttachmentOwnerKind,
  type ComparisonReplay,
  ErrorCode,
  type ErrorInfo,
  InboxKind,
  MCP_TOOL_PREFIX,
  NodeStatus,
  PERF_DIAGNOSE_WORKFLOW_KEY,
  type PerformanceOptimization,
  type ReplaySelection,
  resolveTaskDisplayGroup,
  ServerEventType,
  TaskEvent,
  TaskEventEntity,
  TaskFailedPhase,
  TaskStatus,
  type TaskSummaryDTO,
  taskMachine,
  transition,
} from '@aw/shared';
import type { Clock } from '../../core/clock.ts';
import type { Db } from '../../core/db/database.ts';
import type { UnitOfWork } from '../../core/db/unit-of-work.ts';
import type { Logger } from '../../core/logger.ts';
import type { AttachmentsService } from '../attachments/index.ts';
import type { AttemptsService } from '../attempts/index.ts';
import type { BrowserService } from '../browser/index.ts';
import type { DatabasesService } from '../databases/index.ts';
import type { DeliveriesService } from '../delivery/index.ts';
import type { createReadyDesignKnowledgeReader } from '../designs/index.ts';
import type { GitNetwork, RepoLocks } from '../git/index.ts';
import type { GitReviewsService } from '../git-reviews/index.ts';
import type { InboxService } from '../inbox/index.ts';
import type { KnowledgeService } from '../knowledge/index.ts';
import type { NodeRunContext, NodesService } from '../nodes/index.ts';
import type { Office } from '../office/index.ts';
import type { OpencodeClient } from '../opencode/index.ts';
import type { PlansService } from '../plans/index.ts';
import type { PreviewsService } from '../previews/index.ts';
import type { ProjectsService } from '../projects/index.ts';
import type { RequirementsService } from '../requirements/index.ts';
import type { RolesService } from '../roles/index.ts';
import type { SettingsService } from '../settings/index.ts';
import type { SkillsService } from '../skills/index.ts';
import { recordTaskEvent } from '../timeline/index.ts';
import type { WorkflowsService } from '../workflows/index.ts';
import { comparisonSnapshotPath, type WorktreesService } from '../worktrees/index.ts';
import { createTasksRepo, type Task, type TaskChanges } from './tasks.repo.ts';
import { createVerifySteps } from './tasks.verify.ts';

export type TasksServiceDeps = {
  resolveReplayCases: (projectId: string, selections: ReplaySelection[]) => ComparisonReplay['scenarios'];
  resolvePerformanceCases: (
    projectId: string,
    selections: PerformanceOptimization['cases'],
  ) => PerformanceOptimization['behavior'];
  env: NodeJS.ProcessEnv;
  selectProjectCompound: ReturnType<
    typeof import('../project-modules/index.ts').createProjectModules
  >['selectCompound'];
  selectProjectModule: ReturnType<typeof import('../project-modules/index.ts').createProjectModules>['select'];
  /** The app's CA and proxy for pushing task branches (D175). */
  gitNetwork: () => Promise<GitNetwork>;
  db: Db;
  unit: UnitOfWork;
  clock: Clock;
  log: Logger;
  settings: SettingsService;
  skills: SkillsService;
  prompts: Prompts;
  projects: ProjectsService;
  workflows: WorkflowsService;
  roles: RolesService;
  worktrees: WorktreesService;
  plans: PlansService;
  nodes: NodesService;
  attempts: AttemptsService;
  opencode: OpencodeClient;
  office: Office;
  attachments: AttachmentsService;
  browser: BrowserService;
  previews: PreviewsService;
  requirements: RequirementsService;
  inbox: InboxService;
  deliveries: DeliveriesService;
  databases: DatabasesService;
  knowledge: KnowledgeService;
  gitReviews: GitReviewsService;
  readyDesignKnowledge: ReturnType<typeof createReadyDesignKnowledgeReader>;
  locks: RepoLocks;
  acquireWrite(directory: string): () => void;
  dataDir: string;
};

/** Nodes in these states are working on their step; their titles are the task's current step. */
const WORKING_NODE: readonly NodeStatus[] = [NodeStatus.Running, NodeStatus.WaitingInput, NodeStatus.Verifying];

/** Tasks' records, transitions and summaries, shared by the task lifecycle, context and actions. */
export function createTaskState(deps: TasksServiceDeps) {
  const { db, unit, clock, log, inbox, nodes, attempts, worktrees, projects } = deps;
  const repo = createTasksRepo(db);

  function get(id: string): Task {
    const task = repo.find(id);
    if (task === undefined) throw new AppError(ErrorCode.TaskNotFound, `Task ${id} not found`, { id });
    return task;
  }

  /** Tasks with an open question, permission or acceptance item (08 §2.2 `needs_attention`). */
  const attentionTaskIds = (): Set<string> =>
    new Set(
      inbox
        .listOpen({})
        .filter((item) => ATTENTION_INBOX_KINDS.includes(item.kind))
        .flatMap((item) => (item.taskId === null ? [] : [item.taskId])),
    );

  /** Summaries of several tasks with a fixed number of queries (06 §9: no N+1). */
  function summaries(tasks: readonly Task[]): TaskSummaryDTO[] {
    const ids = tasks.map((t) => t.id);
    const attention = attentionTaskIds();
    const working = new Map<string, string[]>();
    for (const node of nodes.listByTasks(ids).filter((n) => WORKING_NODE.includes(n.status))) {
      working.set(node.taskId, [...(working.get(node.taskId) ?? []), node.title]);
    }
    const progress = new Map<string, string>();
    for (const attempt of attempts.listActiveAll()) {
      if (attempt.taskId !== null && attempt.progress !== null) progress.set(attempt.taskId, attempt.progress);
    }
    return tasks.map((task) => ({
      id: task.id,
      key: task.key,
      title: task.title,
      status: task.status,
      displayGroup: resolveTaskDisplayGroup(
        task.status,
        attention.has(task.id),
        task.result?.frontendVerified === false,
        task.workflowKey === ARTIFACT_WORKFLOW_KEY,
      ),
      project: { id: task.projectId, name: task.projectName },
      workflow: { id: task.workflowId, key: task.workflowKey, name: task.workflowName },
      currentStep: working.get(task.id)?.join('、') ?? null,
      progress: progress.get(task.id) ?? null,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      startedAt: task.startedAt,
      finishedAt: task.finishedAt,
      archivedAt: task.archivedAt,
    }));
  }

  const summary = (task: Task): TaskSummaryDTO => {
    const [result] = summaries([task]);
    if (result === undefined) throw new Error(`No summary for task ${task.id}`);
    return result;
  };

  function publish(taskId: string): void {
    unit.publish({ type: ServerEventType.TaskUpdated, data: summary(get(taskId)) });
  }

  /** Applies a state-machine event with its task event (09 §1). */
  function move(task: Task, event: TaskEvent, to?: TaskStatus, changes: TaskChanges = {}): Task {
    const target = transition(taskMachine, task.status, event, to);
    const now = clock.now();
    const updated = unit.transact(() => {
      repo.updateStatus(task.id, task.status, target, { ...changes, updatedAt: now });
      recordTaskEvent(db, {
        taskId: task.id,
        entity: TaskEventEntity.Task,
        entityId: task.id,
        type: event,
        fromStatus: task.status,
        toStatus: target,
        ...(changes.failure === undefined || changes.failure === null ? {} : { payload: { failure: changes.failure } }),
        createdAt: now,
      });
      return get(task.id);
    });
    log.info({ taskId: task.id, from: task.status, to: target, event }, 'task transition');
    publish(task.id);
    return updated;
  }

  /** A phase failed for good: the task waits for the user's retry or cancel (09 §2). */
  function fail(task: Task, phase: TaskFailedPhase, error: ErrorInfo): Task {
    return unit.transact(() => {
      const failed = move(task, TaskEvent.Fail, undefined, { failedPhase: phase, failure: error });
      inbox.create({
        kind: InboxKind.Failure,
        taskId: task.id,
        nodeId: null,
        attemptId: null,
        title: task.title,
        payload: { phase, error },
      });
      return failed;
    });
  }

  /** What running a node of the task needs (its worktree must be ready). */
  /** The task's attachments (30 §2.2): those of its requirement, then of each change asked for, in order. */
  function attachmentsOf(task: Task): AttachmentDTO[] {
    return deps.attachments.listByOwners([
      { kind: AttachmentOwnerKind.TaskInput, id: task.id },
      ...nodes.listByTask(task.id).map((node) => ({ kind: AttachmentOwnerKind.TaskFeedback, id: node.id })),
    ]);
  }

  /** The requirement as the task's AI sessions read it: followed by the attached files (30 §3.2). */
  function promptRequirement(task: Task, directImages = false): string {
    const section = deps.attachments.promptSection(attachmentsOf(task), MCP_TOOL_PREFIX, { directImages });
    return section === '' ? task.requirement : `${task.requirement}\n\n${section}`;
  }

  function imageSources(task: Task) {
    return deps.attachments.imageSources(attachmentsOf(task));
  }

  function acceptanceProject(task: Task) {
    const project = projects.getRecord(task.projectId);
    const worktree = worktrees.readyByTask(task.id, task.projectId);
    const roots = worktree ? [worktree.path] : [];
    if (projects.canInspect(project)) roots.push(project.repoPath);
    return {
      checkCommand: project.checkCommand,
      previewPages: project.preview?.pages ?? null,
      useIdea:
        project.acceptanceMode === 'auto' &&
        roots.some((root) => existsSync(join(root, '.idea')) || existsSync(join(root, '.run'))),
    };
  }

  const performanceTargetBranch = (task: Task): string =>
    deps.deliveries.latest(task.id)?.targetBranch ?? task.baseBranch;

  function runContext(task: Task): NodeRunContext {
    const worktree = worktrees.readyByTask(task.id, task.projectId);
    if (!worktree) {
      throw new AppError(ErrorCode.StateTransitionInvalid, `Task ${task.key} has no ready worktree`, {
        taskId: task.id,
      });
    }
    const project = projects.getRepository(task.projectId);
    return {
      taskId: task.id,
      projectId: task.projectId,
      taskKey: task.key,
      taskTitle: task.title,
      workflowKey: task.workflowKey,
      ...(task.comparisonReplay === null ? {} : { comparisonReplay: task.comparisonReplay }),
      ...(task.performanceOptimization === null
        ? {}
        : {
            performanceOptimization: { ...task.performanceOptimization, targetBranch: performanceTargetBranch(task) },
          }),
      browserTest: task.browserTest !== null,
      functionalTest: task.functionalTest !== null,
      ...(task.browserCase === null ? {} : { browserCase: task.browserCase }),
      requirement: (directImages = false) => promptRequirement(task, directImages),
      images: imageSources(task),
      directory: worktree.path,
      assertCheckout: () => worktrees.assertCurrentCheckout(worktree),
      ...(worktree.oldRepoPath === null ? {} : { comparisonSnapshot: comparisonSnapshotPath(worktree) }),
      repoPath: project.repoPath,
      baseCommit: worktree.baseCommit,
      checkCommand: task.workflowKey === PERF_DIAGNOSE_WORKFLOW_KEY ? null : project.checkCommand,
      askOnUncertainty: task.checkpoints.ask_on_uncertainty,
    };
  }

  /** 只让失效的任务停在可重试的阶段，不能使同一调度批次的其他任务一起卡住。 */
  function scheduledContext(task: Task) {
    if (task.status !== TaskStatus.Planning && task.status !== TaskStatus.Running) return;
    try {
      return runContext(task);
    } catch (error) {
      if (!(error instanceof AppError && error.code === ErrorCode.AssistantWorkspaceUnavailable)) throw error;
      if (nodes.listByTask(task.id).some((node) => WORKING_NODE.includes(node.status))) return;
      const phase = task.status === TaskStatus.Planning ? TaskFailedPhase.Planning : TaskFailedPhase.Running;
      fail(task, phase, error.toInfo());
    }
  }

  return {
    repo,
    get,
    attentionTaskIds,
    summaries,
    summary,
    publish,
    move,
    fail,
    attachmentsOf,
    imageSources,
    promptRequirement,
    performanceTargetBranch,
    runContext,
    scheduledContext,
    acceptanceProject,
    verify: createVerifySteps(deps),
  };
}
export type TaskState = ReturnType<typeof createTaskState>;
