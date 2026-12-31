import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { relative } from 'node:path';
import type { Prompts } from '@aw/builtin';
import {
  ACTIVE_ATTEMPT_STATUSES,
  AppError,
  ATTEMPT_STATUSES,
  ATTEMPT_SUBMIT_TOOL,
  type AttemptDTO,
  AttemptEvent,
  AttemptKind,
  AttemptStatus,
  type AttemptSummaryDTO,
  attemptMachine,
  BASH_PERMISSION,
  type BrowserTestSubmitTool,
  type DesignReadEvidence,
  ErrorCode,
  type FunctionalTestNode,
  InboxKind,
  isDesignAttemptKind,
  isTerminalState,
  type McpToolName,
  type ModelEffort,
  OPENCODE_AGENT_NAME,
  OPENCODE_FUNCTIONAL_TEST_AGENT,
  PermissionDecision,
  PermissionMode,
  type PermissionPayload,
  type PermissionRule,
  type RecallInput,
  type RecallOutput,
  RoleBaseAgent,
  SessionAgent,
  SKILL_PERMISSION,
  type SkillSnapshot,
  TaskEventEntity,
  TranscriptEntryKind,
  type TranscriptPage,
  TranscriptSystemEvent,
  type UserSkillInput,
} from '@aw/shared';
import type { ModelSlots } from '../model-slots/index.ts';
import {
  type ContextCompactions,
  createMessageId,
  modelSupportsImage,
  type ObjectAttemptPurpose,
  type PromptImage,
  parseModelRef,
  recallPage,
  type SessionDispatcher,
  SessionPurpose,
  sessionPermissionRules,
} from '../opencode/index.ts';
import type { ProjectsService } from '../projects/index.ts';
import { createSkillRuntime, type SkillsService } from '../skills/index.ts';
import { recordTaskEvent } from '../timeline/index.ts';
import { watchSessions } from './attempts.reactions.ts';
import type { Attempt } from './attempts.repo.ts';
import { createSessionView } from './attempts.session-view.ts';
import {
  type AttemptSignal,
  type AttemptStateDeps,
  createAttemptState,
  type DesignContinuation,
  errorOf,
  hasPendingEndCommand,
  type LiveSession,
  systemEntry,
} from './attempts.state.ts';
import { attemptRestrictions, researchChanges } from './attempts.tools.ts';

const SESSION_COMMAND_CLEANUP_TIMEOUT_MS = 5_000;

import {
  grantKey,
  type PermissionReviewer,
  type ReadonlyPermissionPolicy,
  scopedRules,
  type TaskPermissionPolicy,
} from '../permissions/index.ts';
export type AttemptsServiceDeps = AttemptStateDeps & {
  permissionReviewer: PermissionReviewer;
  hiddenTools(attempt: AttemptDTO, agent: string): ReadonlySet<McpToolName>;
  effortsForRole(id: string | null): ModelEffort[];
  taskPolicy(id: string): TaskPermissionPolicy;
  readonlyPolicy(kind: AttemptKind, id: string): ReadonlyPermissionPolicy | undefined;
  skills: SkillsService;
  taskSkills(taskId: string): SkillSnapshot[];
  prompts: Prompts;
  projects: Pick<ProjectsService, 'allowedBash' | 'rememberBash'>;
  slots: ModelSlots;
  sessions: SessionDispatcher;
  compactions: ContextCompactions;
};

export type PromptImageSource = { mime: string; filename: string; path: string };

export type StartAttemptInput = {
  /** Given by an owner that records the attempt before the session can call back (a knowledge turn, 18 §5.3). */
  id?: string;
  kind: AttemptKind;
  taskId: string | null;
  nodeId: string | null;
  roleId: string | null;
  /** The project the session works in: its always-allowed bash patterns join the session rules (D101). */
  projectId: string | null;
  /** The role's base agent, or the researcher: decides the opencode agent and its session rules (12 §2). */
  agent: SessionAgent;
  /** Session working directory: the task worktree. */
  directory: string;
  /** 专员可能排队。取得模型名额后，由业务对象核实原目录及读取权限。 */
  beforeLaunch?: () => Promise<void>;
  comparisonSnapshot?: string;
  /** Session title, `<taskKey> · <node title>` (12 §4.1). */
  title: string;
  /** `provider/model`; null lets opencode pick its default. */
  model: string | null;
  /** Role prompt appended to the agent prompt (12 §2). */
  system?: string;
  /** First message; a function receives whether the attempt's model accepts direct image inputs (30 §3.2). */
  prompt: string | ((directImages: boolean) => string);
  /** PNG / JPEG attachments on this task or initiative; attached directly when the model supports image input. */
  images?: readonly PromptImageSource[];
  /** Check commands a read-only session may run without asking (12 §2). */
  checkCommands?: readonly string[];
  /** The researcher may use the web (18 §5.1). */
  web?: boolean;
  restrictProjectFiles?: boolean;
  browserTestSubmit?: BrowserTestSubmitTool;
  functionalTestNode?: FunctionalTestNode;
  designDatabaseMetadata?: boolean;
  designContinuation?: DesignContinuation;
  delegation?: { parentAttemptId: string; commit: string };
};

/** What re-attaching to a persisted session needs after a restart: the session state lived in memory. */
export type ResumeInput = {
  agent: SessionAgent;
  system: string | undefined;
  functionalTest?: boolean;
};

type ContinueInput = {
  id?: string;
  prompt: string;
  model?: string | null;
  kind?: AttemptKind;
  web?: boolean;
  restrictProjectFiles?: boolean;
} & ResumeInput &
  Pick<StartAttemptInput, 'beforeLaunch'>;

/** Attempt lifecycle (09 §4) and the session protocol (12 §4); opencode-driven end conditions are in the reactions. */
export function createAttemptsService(deps: AttemptsServiceDeps) {
  const { clock, opencode, settings, transcripts, projects, slots, unit, db, log, sessions } = deps;
  const state = createAttemptState(deps);
  const { repo, mustFind, move, record } = state;
  const local = new Map<
    string,
    {
      controller: AbortController;
      cancelTimeout: () => void;
      timeoutAt: number;
      arm: (ms: number) => () => void;
    }
  >();
  const reactions = watchSessions(state, deps, (id) => local.has(id));
  state.onSignal(({ type, attempt }) => {
    if (type !== 'ended') return;
    const run = local.get(attempt.id);
    if (run === undefined) return;
    local.delete(attempt.id);
    run.cancelTimeout();
    run.controller.abort();
  });

  // 委派占用与交互会话共用的额外槽位，父节点继续占用原有调度槽位。
  slots.addCounter(
    () =>
      repo.listByStatus([AttemptStatus.Starting, AttemptStatus.Running]).filter((attempt) => {
        if (attempt.taskId !== null && attempt.kind !== AttemptKind.Delegation) return false;
        const session = state.sessionOf(attempt.id);
        return session === undefined || (!session.parked && session.modelWaitLeftMs === null);
      }).length,
  );

  /**
   * Whether a new attempt starts now or waits for a model slot (D186). Task attempts are dispatched by the scheduler
   * within its share, so only attempts of no task ask; once granted, `launch` runs in the background.
   */
  function waitsForSlot(id: string, taskId: string | null, launch: () => Promise<unknown>): boolean {
    if (taskId !== null) return false;
    return !slots.request({
      id,
      grant: () => {
        state.signal('started', move(mustFind(id), AttemptEvent.SlotGranted));
        state.inBackground(id, async () => {
          await launch();
        });
      },
      moved: () => state.publish(mustFind(id)),
    });
  }

  /**
   * Intranet models have no prices, so the cost opencode reports is always 0: in the offline environment no attempt
   * carries one (D181), and the pages and the assistant only see tokens. It stays stored.
   */
  function toDto(attempt: Attempt): AttemptDTO {
    const dto = state.toDto(attempt);
    return settings.get('network.offline') ? { ...dto, cost: null } : dto;
  }

  function requireReady(): void {
    if (!opencode.isConnected()) throw new AppError(ErrorCode.OpencodeNotReady, 'opencode is not ready');
  }

  function usesSessionCommands(attempt: Attempt, agent: string): boolean {
    if (isDesignAttemptKind(attempt.kind)) return agent === OPENCODE_AGENT_NAME[SessionAgent.Designer];
    return (
      attempt.taskId !== null &&
      attempt.kind === AttemptKind.Execute &&
      agent === OPENCODE_AGENT_NAME[RoleBaseAgent.Executor]
    );
  }

  /** Registers the session as ours, with the attempt timeout running. */
  function track(
    attempt: Attempt,
    session: Pick<
      LiveSession,
      'attemptId' | 'taskId' | 'sessionId' | 'directory' | 'agent' | 'model' | 'system' | 'designContinuation'
    >,
    parked: boolean,
    submitTool: McpToolName | null = ATTEMPT_SUBMIT_TOOL[attempt.kind],
  ): LiveSession {
    const timeoutMs = settings.get('attempt.timeoutMinutes') * 60_000;
    const { promise: released, resolve: release } = Promise.withResolvers<void>();
    const skills =
      attempt.taskId === null
        ? []
        : deps
            .taskSkills(attempt.taskId)
            .filter(({ roleIds }) => roleIds == null || (attempt.roleId !== null && roleIds.includes(attempt.roleId)));
    for (const skill of skills) {
      if (skill.automatic) continue;
      record(attempt, [systemEntry(TranscriptSystemEvent.SkillLoaded, `${skill.name} · v${skill.version}`)]);
    }
    const tracked: LiveSession = {
      skills: createSkillRuntime(skills, deps.skills),
      ...session,
      efforts: attempt.efforts ?? [],
      view: createSessionView(),
      timeoutMs,
      timeoutAt: clock.now() + timeoutMs,
      cancelTimeout: parked ? () => undefined : clock.schedule(timeoutMs, () => reactions.timeOut(attempt.id)),
      modelWaitLeftMs: null,
      stopAfterSubmit: false,
      firstPrompt: null,
      endCommand: usesSessionCommands(attempt, session.agent) ? settings.get('ai.sessionEndCommand') : null,
      finishingCommand: false,
      submitTool,
      parked,
      browserWaiting: false,
      // A session re-attached after a restart waits idle for its answer.
      idle: parked,
      budgetBlocked: false,
      contextOverflow: null,
      pendingAnswers: [],
      stall: null,
      released,
      release,
      permissionStop: new AbortController(),
      deciding: new Map(),
      seenPermissions: new Set(),
      replyingPermissions: new Map(),
      grants: new Set(),
      delegation: new AbortController(),
    };
    state.live.set(session.sessionId, tracked);
    return tracked;
  }

  /** 开始命令单独计时，失败后保留原会话并继续开发。 */
  async function runStartCommand(session: LiveSession, text: string, cancelled: AbortSignal): Promise<void> {
    try {
      await state.runCommand(session, text, { messageId: createMessageId(clock.now()), signal: cancelled });
    } catch (err) {
      if (cancelled.aborted) return;
      if (!(err instanceof AppError)) throw err;
      const attempt = mustFind(session.attemptId);
      log.warn({ err, attemptId: attempt.id }, 'session start command failed');
      record(attempt, [systemEntry(TranscriptSystemEvent.SessionStartCommandFailed)]);
      if (err.details?.responseReceived !== true) await stopUnfinishedStartCommand(session, cancelled);
      if (!cancelled.aborted) {
        state.inbox.dismissOpen({ attemptId: attempt.id });
        reactions.resume(session);
      }
    }
  }

  /** 请求超时或连接断开后，OpenCode 可能仍在执行命令。 */
  async function stopUnfinishedStartCommand(session: LiveSession, cancelled: AbortSignal): Promise<void> {
    try {
      await state.stopSession(
        session,
        AbortSignal.any([cancelled, AbortSignal.timeout(SESSION_COMMAND_CLEANUP_TIMEOUT_MS)]),
      );
    } catch (err) {
      if (!(err instanceof AppError)) throw err;
      log.warn({ err, attemptId: session.attemptId }, 'session start command cleanup failed');
    }
  }

  /** 任务提示发送失败仍按原流程结束尝试。 */
  async function sendOrFail(
    session: LiveSession,
    prompt: string | ((directImages: boolean) => string),
    startCommand: string | null = null,
    imageSources?: readonly PromptImageSource[],
  ): Promise<void> {
    try {
      let messageId: string | undefined;
      if (startCommand !== null) {
        const firstPrompt: NonNullable<LiveSession['firstPrompt']> = {
          messageId: null,
          controller: new AbortController(),
        };
        session.firstPrompt = firstPrompt;
        session.cancelTimeout();
        await runStartCommand(session, startCommand, firstPrompt.controller.signal);
        if (firstPrompt.controller.signal.aborted) return;
        // OpenCode 按原生消息 id 的顺序选取最新提示词，任务消息必须排在开始命令之后。
        messageId = createMessageId(clock.now());
        firstPrompt.messageId = messageId;
        reactions.arm(session, session.timeoutMs);
      }
      let directImages = false;
      let images: PromptImage[] | undefined;
      if (imageSources?.length) {
        const model = session.model ? `${session.model.providerId}/${session.model.modelId}` : null;
        directImages = await modelSupportsImage(opencode, session.directory, model);
        if (mustFind(session.attemptId).status !== AttemptStatus.Running) return;
        if (directImages) {
          images = await Promise.all(
            imageSources.map(async ({ mime, filename, path }) => ({
              mime,
              filename,
              data: await readFile(path),
            })),
          );
          if (mustFind(session.attemptId).status !== AttemptStatus.Running) return;
        }
      }
      const text = typeof prompt === 'function' ? prompt(directImages) : prompt;
      await state.send(session, text, messageId, images);
    } catch (err) {
      const current = mustFind(session.attemptId);
      if (current.status !== AttemptStatus.Running) return;
      move(current, AttemptEvent.SessionError, errorOf(err));
      if (startCommand !== null) await state.stopSession(session);
    }
  }

  async function checkLaunch(id: string, check?: () => Promise<void>): Promise<void> {
    const current = mustFind(id);
    if (current.status !== AttemptStatus.Starting) return;
    try {
      if (check) await check();
      state.assertCheckout(current);
    } catch (err) {
      const attempt = mustFind(id);
      if (attempt.status === AttemptStatus.Starting) move(attempt, AttemptEvent.StartFailed, errorOf(err));
    }
  }

  /** Creates the session of a started (or just granted) attempt and sends the first message. */
  async function launch(id: string, input: StartAttemptInput): Promise<AttemptDTO> {
    record(mustFind(id), [systemEntry(TranscriptSystemEvent.AttemptStarted)]);
    if (input.beforeLaunch || input.taskId !== null) {
      await checkLaunch(id, input.beforeLaunch);
      // 复核期间取消或运行时断开时，不得再向目录派发。
      const attempt = mustFind(id);
      if (attempt.status !== AttemptStatus.Starting) return toDto(attempt);
    }
    const agent =
      input.functionalTestNode === undefined ? OPENCODE_AGENT_NAME[input.agent] : OPENCODE_FUNCTIONAL_TEST_AGENT;
    const mutable =
      input.taskId !== null &&
      input.agent === RoleBaseAgent.Executor &&
      input.comparisonSnapshot === undefined &&
      input.functionalTestNode === undefined &&
      input.browserTestSubmit === undefined;
    const baseRules = sessionPermissionRules(input.agent, settings.get('ai.bashPolicy'), {
      checkCommands: input.checkCommands,
      web: input.web,
      restrictProjectFiles: input.restrictProjectFiles,
      browserTestSubmit: input.browserTestSubmit,
      designKind: isDesignAttemptKind(input.kind) ? input.kind : undefined,
      designDatabaseMetadata: input.designDatabaseMetadata,
      functionalTestNode: input.functionalTestNode,
      offline: settings.get('network.offline'),
      allowedBash: input.projectId === null ? [] : projects.allowedBash(input.projectId),
    });
    if (input.comparisonSnapshot !== undefined) {
      baseRules.push(
        { permission: 'external_directory', pattern: `${input.comparisonSnapshot}/*`, action: 'allow' },
        { permission: 'edit', pattern: `${relative(input.directory, input.comparisonSnapshot)}/*`, action: 'deny' },
        { permission: 'bash', pattern: '*', action: 'deny' },
      );
    }
    let sessionId: string;
    try {
      const permission = mutable ? scopedRules(baseRules) : baseRules;
      const hidden = deps.hiddenTools(toDto(mustFind(id)), agent);
      permission.push(...attemptRestrictions(input.kind, hidden, permission));
      sessionId = await sessions.bind({
        purpose: SessionPurpose.Attempt,
        ownerId: id,
        input: {
          directory: input.directory,
          title: input.title,
          agent,
          permission,
        },
      });
    } catch (err) {
      const current = mustFind(id);
      // The runtime went away while the session was being created (crash, restart, app quit): the attempt is
      // interrupted already and the failed request was part of that.
      if (current.status !== AttemptStatus.Starting) return toDto(current);
      return toDto(move(current, AttemptEvent.StartFailed, errorOf(err)));
    }
    repo.setSession(id, sessionId, mutable ? baseRules : null);
    // 创建会话需要异步等待，期间授权、分支或目录身份都可能改变。
    if (input.beforeLaunch || input.taskId !== null) await checkLaunch(id, input.beforeLaunch);
    const attempt = mustFind(id);
    // The runtime may have gone away (or the task been cancelled) while the session was being created.
    if (attempt.status !== AttemptStatus.Starting) return toDto(attempt);

    const session = track(
      attempt,
      {
        attemptId: id,
        taskId: input.taskId,
        sessionId,
        directory: input.directory,
        agent,
        model: input.model === null ? undefined : parseModelRef(input.model),
        system: input.system,
        designContinuation: input.designContinuation,
      },
      false,
      input.browserTestSubmit ?? ATTEMPT_SUBMIT_TOOL[input.kind],
    );
    // Running before the first prompt, so every event of the session finds the attempt active.
    move(attempt, AttemptEvent.SessionStarted);
    const startCommand = usesSessionCommands(attempt, agent) ? settings.get('ai.sessionStartCommand') : null;
    await sendOrFail(session, input.prompt, startCommand, input.images);
    return toDto(mustFind(id));
  }

  /** 升级前已停在提问处的会话保留命令规则，复用物理会话时按当前阶段重新筛选执行 MCP。 */
  async function restorePermissionRules(attempt: Attempt, resume: ResumeInput, research?: PermissionRule[]) {
    if (!attempt.opencodeSessionId) return;
    const request = { sessionId: attempt.opencodeSessionId, directory: attempt.directory };
    const policy = await opencode.sessionPolicy(request);
    const saved = policy.applied;
    if (mustFind(attempt.id).status !== attempt.status) return;
    const agent = resume.functionalTest ? OPENCODE_FUNCTIONAL_TEST_AGENT : OPENCODE_AGENT_NAME[resume.agent];
    const hidden = deps.hiddenTools(toDto(attempt), agent);
    const upgrade =
      attempt.permissionBaseline === null &&
      attempt.taskId !== null &&
      resume.agent === RoleBaseAgent.Executor &&
      !resume.functionalTest &&
      saved.length > 0 &&
      saved.every((r) => r.permission === 'bash');
    const permission = attemptRestrictions(attempt.kind, hidden, saved);
    if (upgrade) permission.push(...scopedRules(saved));
    if (research) permission.push(...researchChanges(saved, research));
    // 重新规划和重启后回答问题也会复用原会话，业务规则没有变化时仍需校验离线开关。
    if (upgrade) repo.setSession(attempt.id, request.sessionId, saved);
    try {
      await opencode.setPermissions({ ...request, permission, sync: { ...policy, agent } });
    } catch (error) {
      if (upgrade) repo.setSession(attempt.id, request.sessionId, null);
      throw error;
    }
  }

  /** Follows the earlier attempt's session again for a started (or just granted) attempt and sends the next message. */
  async function relaunch(
    id: string,
    previous: Attempt,
    sessionId: string,
    model: string | null,
    input: ContinueInput,
  ): Promise<AttemptDTO> {
    record(mustFind(id), [systemEntry(TranscriptSystemEvent.AttemptStarted)]);
    // The previous turn on this session may still be winding down (the abort after its submit); its last events
    // must not reach the new attempt.
    const winding = state.live.get(sessionId);
    const binding = sessions.bind({
      purpose: SessionPurpose.Attempt,
      ownerId: id,
      existing: sessionId,
      ...(winding === undefined ? {} : { after: winding.released }),
    });
    sessionId = typeof binding === 'string' ? binding : await binding;
    if (input.beforeLaunch || previous.taskId !== null) await checkLaunch(id, input.beforeLaunch);
    const attempt = mustFind(id);
    // Cancelled while waiting.
    if (attempt.status !== AttemptStatus.Starting) return toDto(attempt);
    try {
      const research =
        input.agent === SessionAgent.Researcher
          ? sessionPermissionRules(input.agent, settings.get('ai.bashPolicy'), {
              web: input.web,
              restrictProjectFiles: input.restrictProjectFiles,
              offline: settings.get('network.offline'),
            })
          : undefined;
      await restorePermissionRules(attempt, input, research);
    } catch (error) {
      const current = mustFind(id);
      return toDto(
        current.status === AttemptStatus.Starting ? move(current, AttemptEvent.StartFailed, errorOf(error)) : current,
      );
    }
    // 恢复原生权限也是一次跨进程等待，派发前仍以当前工作区为准。
    if (input.beforeLaunch || previous.taskId !== null) await checkLaunch(id, input.beforeLaunch);
    if (mustFind(id).status !== AttemptStatus.Starting) return toDto(mustFind(id));
    const session = track(
      attempt,
      {
        attemptId: id,
        taskId: previous.taskId,
        sessionId,
        directory: previous.directory,
        agent: OPENCODE_AGENT_NAME[input.agent],
        model: model === null ? undefined : parseModelRef(model),
        system: input.system,
      },
      false,
    );
    move(attempt, AttemptEvent.SessionStarted);
    await sendOrFail(session, input.prompt);
    return toDto(mustFind(id));
  }

  // 业务对象、轮次和执行须同时可见。只在提交后派发，回滚时撤回尚未获准的排队请求。
  function insertAttempt(id: string, queued: boolean, insert: () => void): void {
    try {
      unit.transact(insert);
    } catch (err) {
      if (queued) slots.cancel(id);
      throw err;
    }
  }

  /**
   * Creates the session and sends the first message (12 §4.1); the attempt is then `running`. The attempt row is
   * written before the first await, so a caller that does not wait still sees it as active. An attempt of no task
   * that finds every model slot taken returns `queued` at once and starts once it gets one (D186).
   */
  async function start(input: StartAttemptInput, onInsert?: () => void): Promise<AttemptDTO> {
    requireReady();
    const id = input.id ?? randomUUID();
    const queued = waitsForSlot(id, input.taskId, () => launch(id, input));
    insertAttempt(id, queued, () => {
      repo.insert({
        id,
        taskId: input.taskId,
        nodeId: input.nodeId,
        roleId: input.roleId,
        projectId: input.projectId,
        kind: input.kind,
        seq: repo.nextSeq(input),
        status: queued ? AttemptStatus.Queued : AttemptStatus.Starting,
        model: input.model,
        efforts: input.delegation
          ? mustFind(input.delegation.parentAttemptId).efforts
          : deps.effortsForRole(input.roleId),
        directory: input.directory,
        opencodeSessionId: null,
        nudges: 0,
        startedAt: clock.now(),
      });
      if (input.delegation !== undefined && input.taskId !== null) {
        recordTaskEvent(db, {
          taskId: input.taskId,
          entity: TaskEventEntity.Attempt,
          entityId: id,
          type: 'note',
          payload: input.delegation,
          createdAt: clock.now(),
        });
      }
      onInsert?.();
    });
    state.publish(mustFind(id));
    if (input.kind === AttemptKind.Delegation) slots.changed();
    return queued ? toDto(mustFind(id)) : launch(id, input);
  }

  /**
   * A new attempt on the session of an earlier one (re-planning, 12 §4.3; a knowledge follow-up, 18 §5.3; PPT work,
   * 23 §4.1): the model keeps what it read and receives `prompt` as the next message, with the previous attempt's
   * model and kind unless `model` / `kind` give others. Synchronous up to sending, like `start`, and queued like it.
   */
  async function continueSession(previousId: string, input: ContinueInput, onInsert?: () => void): Promise<AttemptDTO> {
    requireReady();
    const previous = mustFind(previousId);
    if (previous.opencodeSessionId === null) {
      throw new AppError(ErrorCode.AttemptNotFound, `Attempt ${previousId} has no session`, { id: previousId });
    }
    const model = input.model === undefined ? previous.model : input.model;
    // A PPT's outline and pages are different kinds of work on one session (23 §7.1).
    const kind = input.kind ?? previous.kind;
    const id = input.id ?? randomUUID();
    const sessionId = previous.opencodeSessionId;
    const queued = waitsForSlot(id, previous.taskId, () => relaunch(id, previous, sessionId, model, input));
    insertAttempt(id, queued, () => {
      repo.insert({
        id,
        taskId: previous.taskId,
        nodeId: previous.nodeId,
        roleId: previous.roleId,
        projectId: previous.projectId,
        kind,
        seq: repo.nextSeq({ ...previous, kind }),
        status: queued ? AttemptStatus.Queued : AttemptStatus.Starting,
        model,
        efforts: deps.effortsForRole(previous.roleId),
        directory: previous.directory,
        opencodeSessionId: previous.opencodeSessionId,
        permissionBaseline: previous.permissionBaseline,
        nudges: 0,
        startedAt: clock.now(),
      });
      onInsert?.();
    });
    state.publish(mustFind(id));
    return queued ? toDto(mustFind(id)) : relaunch(id, previous, sessionId, model, input);
  }

  function activeSkillAttempt(id: string) {
    const session = state.sessionOf(id);
    const attempt = mustFind(id);
    const { taskId } = attempt;
    if (!session || !taskId || attempt.status !== AttemptStatus.Running)
      throw new AppError(ErrorCode.McpAttemptUnresolved, 'No active task session');
    state.assertCheckout(attempt);
    return { session, attempt, taskId };
  }

  function skillSession(id: string, signal?: AbortSignal) {
    const { session, attempt, taskId } = activeSkillAttempt(id);
    const policy = deps.taskPolicy(taskId);
    const context: Parameters<typeof session.skills.use>[1] = {
      directory: session.directory,
      outputDirectory: session.directory,
      signal: signal ? AbortSignal.any([signal, session.permissionStop.signal]) : session.permissionStop.signal,
      onLoad: (skill) =>
        record(attempt, [systemEntry(TranscriptSystemEvent.SkillLoaded, `${skill.name} · v${skill.version}`)]),
      ...(attempt.permissionBaseline !== null &&
      session.agent === OPENCODE_AGENT_NAME[SessionAgent.Executor] &&
      attempt.kind === AttemptKind.Execute
        ? {
            access: {
              mode: policy.mode,
              grants: session.grants,
              verifyExecution() {
                // 已有人工答复继续生效，复制包期间撤销的完全访问不能再代替人工批准。
                activeSkillAttempt(id);
                if (policy.mode === PermissionMode.Full && deps.taskPolicy(taskId).mode !== PermissionMode.Full)
                  throw new AppError(ErrorCode.McpToolNotAllowed, 'Task script execution permission changed');
              },
              expire: (permissionId) => {
                state.inbox.completePermission(id, permissionId, undefined);
                if (state.sessionOf(id) === session && mustFind(id).status === AttemptStatus.Running)
                  reactions.resume(session);
              },
              ask({ permissionId, permission, patterns }) {
                record(attempt, [
                  { kind: TranscriptEntryKind.Permission, data: { permissionId, permission, patterns } },
                ]);
                state.inbox.create({
                  kind: InboxKind.Permission,
                  taskId: attempt.taskId,
                  nodeId: attempt.nodeId,
                  attemptId: id,
                  title: patterns.join(' '),
                  payload: {
                    opencodePermissionId: permissionId,
                    sessionId: session.sessionId,
                    directory: session.directory,
                    permission,
                    patterns,
                  },
                });
                state.park(session, attempt);
              },
            },
          }
        : {}),
    };
    return { runtime: session.skills, context };
  }

  return {
    get: (id: string): AttemptDTO => toDto(mustFind(id)),
    assertTaskCheckout: state.assertCheckout,
    /** The project the attempt's session works in (none for debug attempts and PPTs without a project). */
    projectOf: (id: string): string | null => mustFind(id).projectId,
    /** Summaries of several attempts at once (a list page), by id. */
    summaries: (ids: readonly string[]): Map<string, AttemptSummaryDTO> =>
      new Map(repo.findMany(ids).map((a) => [a.id, state.toSummary(a)])),
    isReady: (): boolean => opencode.isConnected(),
    requireReady,
    canStartDelegation: slots.isFree,
    delegationSignal(id: string, sessionId: string): AbortSignal | undefined {
      const session = state.live.get(sessionId);
      if (
        session?.attemptId !== id ||
        mustFind(id).status !== AttemptStatus.Running ||
        session.delegation.signal.aborted
      )
        return undefined;
      return session.delegation.signal;
    },
    onSignal: state.onSignal,
    waitForSessionRelease: (id: string) => state.sessionOf(id)?.released,

    /** A node’s execution, review and delegation attempts, oldest first. */
    listByNode: (nodeId: string): AttemptSummaryDTO[] => repo.listByNode(nodeId).map(state.toSummary),
    /** Every active attempt, for task summaries. */
    listActiveAll: (): AttemptSummaryDTO[] => repo.listByStatus(ACTIVE_ATTEMPT_STATUSES).map(state.toSummary),
    /** Active (queued / starting / running) attempts of a task. */
    listActive: (taskId: string): AttemptSummaryDTO[] =>
      repo.listByTask(taskId, ACTIVE_ATTEMPT_STATUSES).map(state.toSummary),
    listByTask: (taskId: string): AttemptSummaryDTO[] => repo.listByTask(taskId, ATTEMPT_STATUSES).map(state.toSummary),
    latestPlanAttempt: (taskId: string): AttemptDTO | undefined => {
      const attempt = repo.findLatestPlan(taskId);
      return attempt === undefined ? undefined : toDto(attempt);
    },
    async recall(attempt: AttemptDTO, input: RecallInput, signal?: AbortSignal): Promise<RecallOutput> {
      if (attempt.opencodeSessionId === null)
        throw new AppError(ErrorCode.McpAttemptUnresolved, 'Attempt has no physical session');
      return recallPage(
        opencode,
        {
          sessionId: attempt.opencodeSessionId,
          directory: attempt.directory,
          kind: 'attempt',
          agent: state.sessionOf(attempt.id)?.agent,
        },
        input,
        signal,
      );
    },
    hasActiveDirectory: repo.hasActiveDirectory,
    contextOwner(sessionId: string, directory: string) {
      const session = state.live.get(sessionId);
      if (
        !session ||
        session.directory !== directory ||
        session.recovery?.phase === 'compacting' ||
        mustFind(session.attemptId).status !== AttemptStatus.Running
      )
        return undefined;
      return { kind: 'attempt' as const, id: session.attemptId, taskId: session.taskId };
    },
    contextSource(id: string) {
      const a = mustFind(id);
      return {
        owner: { kind: 'attempt' as const, id, taskId: a.taskId },
        sessionId: a.opencodeSessionId,
        directory: a.directory,
        model: a.model,
        stopped: a.error?.code === ErrorCode.AttemptContextBudget,
      };
    },
    contextNotice(id: string, event: TranscriptSystemEvent, detail?: string) {
      record(mustFind(id), [systemEntry(event, detail)]);
    },
    manageContext(sessionId: string, model: string, nativeReason?: string) {
      const s = state.live.get(sessionId);
      if (!s) return;
      s.contextModel = model;
      if (nativeReason) s.nativeReason = nativeReason;
      else delete s.pendingPrompt;
    },
    blockContext: reactions.blockContext,
    useSkill(id: string, input: UserSkillInput, signal?: AbortSignal) {
      const { runtime, context } = skillSession(id, signal);
      return runtime.use(input, context);
    },
    excelSkills(id: string, signal?: AbortSignal) {
      const { runtime, context } = skillSession(id, signal);
      return runtime.excel(context);
    },
    liveAgentOf: (attemptId: string): string | undefined => state.sessionOf(attemptId)?.agent,
    roleIdOf: (attemptId: string): string | null => mustFind(attemptId).roleId,
    usesRole: (roleId: string): boolean => repo.hasRole(roleId),

    start,

    /** 本地浏览器用例复用尝试的状态、取消、超时和证据目录。 */
    async runLocal(
      input: Pick<StartAttemptInput, 'taskId' | 'projectId' | 'nodeId' | 'roleId' | 'directory'>,
      work: (attempt: AttemptDTO, signal: AbortSignal) => Promise<void>,
    ): Promise<void> {
      const id = randomUUID();
      const kind = AttemptKind.Execute;
      repo.insert({
        ...input,
        id,
        kind,
        seq: repo.nextSeq({ ...input, kind }),
        status: AttemptStatus.Starting,
        model: null,
        opencodeSessionId: null,
        nudges: 0,
        startedAt: clock.now(),
      });
      const controller = new AbortController();
      const timeoutMs = settings.get('attempt.timeoutMinutes') * 60_000;
      const arm = (ms: number) =>
        clock.schedule(ms, () =>
          move(mustFind(id), AttemptEvent.Timeout, {
            code: ErrorCode.AttemptTimeout,
            message: 'Browser case timed out',
          }),
        );
      local.set(id, { controller, arm, cancelTimeout: arm(timeoutMs), timeoutAt: clock.now() + timeoutMs });
      const attempt = move(mustFind(id), AttemptEvent.SessionStarted);
      record(attempt, [systemEntry(TranscriptSystemEvent.AttemptStarted)]);
      try {
        await work(toDto(attempt), controller.signal);
      } catch (err) {
        const current = repo.find(id);
        if (current?.status === AttemptStatus.Running) move(current, AttemptEvent.SessionError, errorOf(err));
      }
    },

    async waitForBrowserInput(id: string, wait: () => Promise<void>): Promise<void> {
      const session = state.sessionOf(id);
      const attempt = mustFind(id);
      if (session === undefined || attempt.status !== AttemptStatus.Running)
        throw new AppError(ErrorCode.McpAttemptUnresolved, 'The browser test attempt ended');
      const pending = wait();
      session.browserWaiting = true;
      state.park(session, attempt);
      try {
        await pending;
        if (session.idle)
          session.pendingAnswers.push(
            'The user finished verification in the same test tab. Read the current page and continue the test from that step.',
          );
      } finally {
        session.browserWaiting = false;
        if (mustFind(id).status === AttemptStatus.Running) reactions.resume(session);
      }
    },

    async waitForLocalInput(id: string, wait: () => Promise<void>): Promise<void> {
      const run = local.get(id);
      if (run === undefined) throw new AppError(ErrorCode.AttemptNotFound, 'The local attempt ended');
      const remaining = Math.max(0, run.timeoutAt - clock.now());
      run.cancelTimeout();
      const pending = wait();
      state.signal('awaiting_input', mustFind(id));
      try {
        await pending;
      } finally {
        if (!run.controller.signal.aborted) {
          run.timeoutAt = clock.now() + remaining;
          run.cancelTimeout = run.arm(remaining);
          state.signal('input_answered', mustFind(id));
        }
      }
    },

    async dispatchObjectAttempt(
      input: {
        previousId: string | undefined;
        followUp: () => ContinueInput;
        /** 在执行行写入后同步写入对应的业务记录，失败一起回滚。 */
        onInsert?: () => void;
      } & (
        | {
            purpose: Exclude<ObjectAttemptPurpose, typeof SessionPurpose.PlanningRevision>;
            first: () => StartAttemptInput;
          }
        | { purpose: typeof SessionPurpose.PlanningRevision; previousId: string }
      ),
    ): Promise<AttemptDTO> {
      const previousSession = input.previousId === undefined ? null : mustFind(input.previousId).opencodeSessionId;
      if (input.previousId !== undefined && sessions.shouldContinueAttempt(input.purpose, previousSession))
        return continueSession(input.previousId, input.followUp(), input.onInsert);
      if ('first' in input) return start(input.first(), input.onInsert);
      throw new AppError(ErrorCode.AttemptNotFound, 'The planning attempt has no retained session');
    },

    /** The latest attempt on an opencode session; MCP calls are attributed by it (12 §3). */
    findLatestBySession(sessionId: string): AttemptDTO | undefined {
      const attempt = repo.findLatestBySession(sessionId);
      return attempt === undefined ? undefined : toDto(attempt);
    },

    /** `submit_*` succeeded: the attempt is done; further generation is stopped once the call returns. */
    markSubmitted(id: string): AttemptDTO {
      const updated = move(mustFind(id), AttemptEvent.Submitted);
      const session = state.sessionOf(id);
      if (session !== undefined) session.stopAfterSubmit = true;
      return toDto(updated);
    },

    /** 仍由结束命令占用原会话的任务，调度器要等收尾后再发下一个开始命令。 */
    tasksClosingSessions(): ReadonlySet<string> {
      const ids = new Set<string>();
      for (const session of state.live.values()) {
        if (session.taskId !== null && hasPendingEndCommand(session)) ids.add(session.taskId);
      }
      return ids;
    },

    /** 完成命令需要使用原任务目录，清理工作树前等待当前收尾。 */
    async waitForEndCommands(taskId: string): Promise<void> {
      await Promise.all(
        [...state.live.values()]
          .filter((session) => session.taskId === taskId && hasPendingEndCommand(session))
          .map((session) => session.released),
      );
    },

    /** User abort (11 §6) or task cancellation. */
    async abort(id: string): Promise<AttemptDTO> {
      const updated = move(mustFind(id), AttemptEvent.Abort);
      record(updated, [systemEntry(TranscriptSystemEvent.Aborted)]);
      const session = state.sessionOf(id);
      if (session !== undefined) await state.stopSession(session);
      return toDto(updated);
    },

    /** `report_progress` (12 §6.8): one line kept in memory and pushed to the renderer (D41). */
    reportProgress(id: string, message: string): void {
      state.progress.set(id, message);
      state.publish(mustFind(id));
    },

    /**
     * An answer to the attempt's question (12 §4.2): sent as the next message once the session waits for nothing
     * else; while it is still working the answer waits for its next idle. After a restart the persisted session is
     * re-attached. An attempt that already ended keeps the answer only in the task context.
     */
    async deliverAnswer(attemptId: string, text: string, restore: () => ResumeInput): Promise<void> {
      const attempt = mustFind(attemptId);
      if (attempt.status !== AttemptStatus.Running || attempt.opencodeSessionId === null) return;
      let session = state.sessionOf(attemptId);
      if (!session) {
        const resume = restore();
        await restorePermissionRules(attempt, resume);
        if (mustFind(attemptId).status !== AttemptStatus.Running) return;
        session =
          state.sessionOf(attemptId) ??
          track(
            attempt,
            {
              attemptId,
              taskId: attempt.taskId,
              sessionId: attempt.opencodeSessionId,
              directory: attempt.directory,
              agent: resume.functionalTest ? OPENCODE_FUNCTIONAL_TEST_AGENT : OPENCODE_AGENT_NAME[resume.agent],
              model: attempt.model === null ? undefined : parseModelRef(attempt.model),
              system: resume.system,
            },
            true,
            null,
          );
      }
      session.pendingAnswers.push(text);
      reactions.resume(session);
    },

    /** 明确选择范围后由应用记住任务命令，OpenCode 仅获得本次许可。 */
    async replyPermission(
      attemptId: string,
      payload: PermissionPayload,
      reply: PermissionDecision,
      scope?: 'task' | 'project',
    ): Promise<void> {
      const attempt = mustFind(attemptId);
      if (
        (attempt.kind === AttemptKind.Research ||
          (isDesignAttemptKind(attempt.kind) && payload.permission === BASH_PERMISSION)) &&
        reply === PermissionDecision.Always
      )
        reply = PermissionDecision.Once;
      const scoped = attempt.permissionBaseline !== null || payload.bashGrant !== undefined;
      if (
        scope &&
        (reply !== PermissionDecision.Always ||
          !payload.bashGrant ||
          !attempt.taskId ||
          (scope === 'project' && !attempt.projectId))
      ) {
        throw new AppError(ErrorCode.ValidationFailed, 'Unavailable permission scope');
      }
      if (reply !== PermissionDecision.Reject) state.assertCheckout(attempt);
      const session = state.sessionOf(attemptId);
      if (payload.permission === SKILL_PERMISSION) {
        if (!session) throw new AppError(ErrorCode.PermissionRequestExpired, 'Skill request expired');
        const problem = session.skills.reply(payload.opencodePermissionId, reply);
        state.inbox.completePermission(
          attemptId,
          payload.opencodePermissionId,
          problem ? PermissionDecision.Reject : reply,
        );
        if (problem) {
          reactions.resume(session);
          throw problem;
        }
        return;
      }
      if (session?.replyingPermissions.has(payload.opencodePermissionId))
        throw new AppError(ErrorCode.InboxItemClosed, 'Permission reply in progress');
      session?.replyingPermissions.set(payload.opencodePermissionId, undefined);
      try {
        await opencode.replyPermission({
          permissionId: payload.opencodePermissionId,
          directory: payload.directory,
          reply: scoped && reply === PermissionDecision.Always ? PermissionDecision.Once : reply,
        });
      } catch (error) {
        // 如果 SSE 已收到原生结果，但 HTTP 回复丢失，按实际结果收卡；只在 HTTP 成功后记住授权。
        const received = session?.replyingPermissions.get(payload.opencodePermissionId);
        if (received || (error instanceof AppError && error.code === ErrorCode.PermissionRequestExpired)) {
          state.inbox.completePermission(attemptId, payload.opencodePermissionId, received);
          if (session) reactions.resume(session);
        }
        throw error;
      } finally {
        session?.replyingPermissions.delete(payload.opencodePermissionId);
      }
      if (scoped && reply === PermissionDecision.Always) {
        if (payload.bashGrant && attempt.taskId) {
          if (scope === 'project' && attempt.projectId)
            deps.permissionReviewer.remember('projectId', attempt.projectId, payload.bashGrant);
          else deps.permissionReviewer.remember('taskId', attempt.taskId, payload.bashGrant);
        } else if (payload.permission !== BASH_PERMISSION) session?.grants.add(grantKey(payload));
      }
      state.inbox.completePermission(attemptId, payload.opencodePermissionId, reply, scope);
      const { projectId } = attempt;
      if (
        !scoped &&
        reply === PermissionDecision.Always &&
        payload.permission === BASH_PERMISSION &&
        projectId !== null
      ) {
        projects.rememberBash(projectId, payload.patterns);
      }
    },

    /** Once nothing is left to wait for (the permission item was resolved), the session resumes. */
    resumeIfAnswered(attemptId: string): void {
      const session = state.sessionOf(attemptId);
      if (session !== undefined) reactions.resume(session);
    },

    /**
     * Deletes ended attempts with their transcripts (a deleted knowledge conversation, 18 §3). A session that just
     * ended may still be winding down (the submit call returning, the abort after it): it is stopped and no longer
     * followed, so its last events find no attempt to update and the abort we would have sent after the submit is
     * not lost.
     */
    delete(ids: readonly string[]): void {
      const attempts = ids.map(mustFind);
      for (const attempt of attempts) {
        const session = state.sessionOf(attempt.id);
        if (session === undefined) continue;
        state.releaseSession(session);
        state.inBackground(attempt.id, () => state.stopSession(session));
      }
      repo.deleteMany(ids);
      for (const attempt of attempts) transcripts.remove(attempt);
    },

    recordDesignRead(id: string, evidence: DesignReadEvidence): void {
      record(mustFind(id), [{ kind: TranscriptEntryKind.DesignRead, data: evidence }]);
    },

    async *designReads(id: string): AsyncGenerator<DesignReadEvidence> {
      for await (const entry of transcripts.snapshot(mustFind(id))) {
        if (entry.kind === TranscriptEntryKind.DesignRead) yield entry.data;
      }
    },

    transcript(id: string, afterSeq: number): TranscriptPage {
      const attempt = mustFind(id);
      return transcripts.read(attempt, afterSeq, isTerminalState(attemptMachine, attempt.status));
    },

    /**
     * Startup: sessions of a previous run are gone, so attempts still active then are interrupted (03 §2.1), except
     * those waiting for the answer to a blocking question: their persisted session continues when it arrives.
     */
    recover: reactions.interruptActive,
  };
}
export type AttemptsService = ReturnType<typeof createAttemptsService>;
export type { AttemptSignal };
