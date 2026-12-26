import {
  AppError,
  type AttemptDTO,
  type AttemptEvent,
  AttemptKind,
  type AttemptSummaryDTO,
  attemptMachine,
  ErrorCode,
  type ErrorInfo,
  InboxKind,
  isTerminalState,
  type McpToolName,
  type ModelEffort,
  type PermissionDecision,
  ServerEventType,
  TaskEventEntity,
  TranscriptEntryKind,
  TranscriptSystemEvent,
  transition,
} from '@aw/shared';
import type { Clock } from '../../core/clock.ts';
import type { Db } from '../../core/db/database.ts';
import type { UnitOfWork } from '../../core/db/unit-of-work.ts';
import type { Logger } from '../../core/logger.ts';
import type { InboxService } from '../inbox/index.ts';
import type { ModelSlots } from '../model-slots/index.ts';
import type { ModelRef, OpencodeClient, OpencodeEvent, OpencodeEventType, PromptImage } from '../opencode/index.ts';
import type { SettingsService } from '../settings/index.ts';
import type { SkillRuntime } from '../skills/index.ts';
import { recordTaskEvent } from '../timeline/index.ts';
import { type Attempt, createAttemptsRepo } from './attempts.repo.ts';
import type { SessionView } from './attempts.session-view.ts';
import type { NewTranscriptEntry, TranscriptStore } from './attempts.transcript.ts';

/** In-memory state of a session we created, kept until it goes quiet so trailing events still reach the transcript. */
export type DesignContinuation = { title: string; prompt: string };

export type LiveSession = {
  skills: SkillRuntime;
  permissionStop: AbortController;
  deciding: Map<string, { controller: AbortController; waiting: boolean }>;
  seenPermissions: Set<string>;
  replyingPermissions: Map<string, PermissionDecision | undefined>;
  grants: Set<string>;
  attemptId: string;
  delegation: AbortController;
  taskId: string | null;
  sessionId: string;
  directory: string;
  agent: string;
  model: ModelRef | undefined;
  efforts: ModelEffort[];
  system: string | undefined;
  view: SessionView;
  timeoutMs: number;
  /** When the running timeout falls due. */
  timeoutAt: number;
  cancelTimeout: () => void;
  /**
   * opencode is retrying a failed model request (the model service is down): the timeout is stopped with this much
   * left until the session sends a request again (D163). Null otherwise.
   */
  modelWaitLeftMs: number | null;
  /** Set once the result was submitted: further generation is stopped when the submit call completes (12 §4.2). */
  stopAfterSubmit: boolean;
  /** 收到首条任务消息的原生事件前，空闲和错误事件属于开始命令。 */
  firstPrompt: { messageId: string | null; controller: AbortController } | null;
  endCommand: string | null;
  finishingCommand: boolean;
  submitTool: McpToolName | null;
  /** 设计续作时保留本轮目标，不必重发完整扫描清单。 */
  designContinuation?: DesignContinuation | undefined;
  /** Waiting for the user (blocking question or permission); the timeout does not run meanwhile. */
  parked: boolean;
  browserWaiting: boolean;
  /** The last turn ended and no message was sent since. */
  idle: boolean;
  /** 发送已被预算阻断。未决审批完成后结束尝试。 */
  budgetBlocked: boolean;
  contextModel?: string;
  nativeReason?: string;
  /** 只有首次预算上报之前的输入尚未到达模型。 */
  pendingPrompt?: { text: string; images: readonly PromptImage[] | undefined };
  recovery?: { phase: 'compacting' } | { phase: 'resuming' | 'spent'; messageId: string };
  /** OpenCode may recover from this error by compacting before the session goes idle. */
  contextOverflow: Extract<OpencodeEvent, { type: typeof OpencodeEventType.Error }> | null;
  /** Answers to send at the next opportunity (the session was busy, or other questions are still open). */
  pendingAnswers: string[];
  /**
   * The model service stalled and the reply is being stopped (D217): `stopped` settles once the abort returned, the
   * first idle (`idled`) then sends the model-stalled prompt (`continued`). Until the continuation reports busy, the
   * stopped reply's abort error and late idle events are not the session's.
   */
  stall: { stopped: Promise<void>; idled: boolean; continued: boolean } | null;
  /** Resolves once we stop following the session (its last turn went idle, or the runtime was lost). */
  released: Promise<void>;
  release: () => void;
};

export function hasPendingEndCommand(session: LiveSession): boolean {
  return session.endCommand !== null && (session.stopAfterSubmit || session.finishingCommand);
}

/**
 * What the owner of an attempt (a node, a plan, an acceptance review) needs to hear about: the attempt ended (in any
 * terminal state), a queued attempt got its model slot and its session is being created (`started`, D186), or its
 * session started or stopped waiting for the user.
 */
export type AttemptSignal = {
  type: 'started' | 'ended' | 'awaiting_input' | 'input_answered' | 'end_command_finished';
  attempt: Attempt;
};

export type AttemptStateDeps = {
  assertTaskDirectory(taskId: string, directory: string): void;
  settings: SettingsService;
  db: Db;
  unit: UnitOfWork;
  clock: Clock;
  log: Logger;
  opencode: OpencodeClient;
  inbox: InboxService;
  transcripts: TranscriptStore<{ id: string; taskId: string | null; kind: AttemptKind }>;
  slots: Pick<ModelSlots, 'changed' | 'cancel' | 'position'>;
};

/** An expected failure (opencode request, not ready …) as the error recorded on the attempt; anything else is a bug. */
export function errorOf(err: unknown): ErrorInfo {
  if (err instanceof AppError) return err.toInfo();
  throw err;
}

export const systemEntry = (event: TranscriptSystemEvent, detail?: string): NewTranscriptEntry => ({
  kind: TranscriptEntryKind.System,
  data: { event, ...(detail === undefined ? {} : { detail }) },
});

/** What the attempt service and its session reactions share: records, live sessions and the transition helper. */
export function createAttemptState({
  assertTaskDirectory,
  db,
  unit,
  clock,
  log,
  opencode,
  inbox,
  transcripts,
  slots,
  settings,
}: AttemptStateDeps) {
  const repo = createAttemptsRepo(db);
  /** By opencode session id. */
  const live = new Map<string, LiveSession>();
  /** `report_progress` lines of active attempts (D41). */
  const progress = new Map<string, string>();
  const listeners = new Set<(signal: AttemptSignal) => void>();

  function mustFind(id: string): Attempt {
    const attempt = repo.find(id);
    if (attempt === undefined) throw new AppError(ErrorCode.AttemptNotFound, `No attempt ${id}`, { id });
    return attempt;
  }

  function assertCheckout(attempt: Pick<AttemptDTO, 'taskId' | 'kind' | 'directory'>) {
    // 只读委派有独立的冻结快照目录，其他正式任务尝试必须仍处于原任务检出。
    if (attempt.taskId !== null && attempt.kind !== AttemptKind.Delegation)
      assertTaskDirectory(attempt.taskId, attempt.directory);
  }

  function toSummary({
    permissionBaseline: _baseline,
    efforts: _efforts,
    directory: _d,
    opencodeSessionId: _s,
    tokensInput: _i,
    tokensOutput: _o,
    cost: _c,
    roleId: _r,
    ...a
  }: Attempt): AttemptSummaryDTO {
    return { ...a, progress: progress.get(a.id) ?? null, queuePosition: slots.position(a.id) };
  }

  function publish(attempt: Attempt): void {
    unit.publish({
      type: ServerEventType.AttemptUpdated,
      data: { taskId: attempt.taskId, nodeId: attempt.nodeId, attempt: toSummary(attempt) },
    });
  }

  /** Owners react synchronously once the change committed; a failing reaction has no caller to report to. */
  function signal(type: AttemptSignal['type'], attempt: Attempt): void {
    unit.afterCommit(() => {
      if (type === 'ended') sessionOf(attempt.id)?.delegation.abort();
      for (const listener of listeners) {
        try {
          listener({ type, attempt });
        } catch (err) {
          log.error({ err, attemptId: attempt.id, signal: type }, 'attempt signal handler failed');
        }
      }
    });
  }

  const sessionOf = (attemptId: string) => [...live.values()].find((s) => s.attemptId === attemptId);

  /** Stops following a session: later events of it are ignored until a new attempt tracks it. */
  function releaseSession(session: LiveSession): void {
    if (live.get(session.sessionId) === session) {
      live.delete(session.sessionId);
      if (hasPendingEndCommand(session)) {
        inbox.dismissOpen({ attemptId: session.attemptId, kind: InboxKind.Permission });
        signal('end_command_finished', mustFind(session.attemptId));
      }
    }
    session.permissionStop.abort();
    session.firstPrompt?.controller.abort();
    session.delegation.abort();
    session.release();
  }

  /** An open blocking question or a pending permission request of the attempt: the session waits for the user. */
  function waitsForUser(attemptId: string): boolean {
    const session = sessionOf(attemptId);
    return (
      (session && [...session.deciding.values()].some((ticket) => ticket.waiting)) ||
      session?.browserWaiting === true ||
      inbox
        .listOpen({ attemptId })
        .some(
          (item) => item.kind === InboxKind.Permission || (item.kind === InboxKind.Question && item.payload.blocking),
        )
    );
  }

  /** Only an open blocking question survives a lost runtime: the session is persisted, a permission request is not. */
  function waitsForAnswer(attemptId: string): boolean {
    return inbox
      .listOpen({ attemptId, kind: InboxKind.Question })
      .some((item) => item.kind === InboxKind.Question && item.payload.blocking);
  }

  return {
    repo,
    inbox,
    live,
    progress,
    mustFind,
    assertCheckout,
    publish,
    signal,
    sessionOf,
    releaseSession,
    waitsForUser,
    waitsForAnswer,
    toSummary,
    toDto: (attempt: Attempt): AttemptDTO => {
      const { roleId: _roleId, permissionBaseline: _baseline, efforts: _efforts, ...rest } = attempt;
      return { ...rest, progress: progress.get(attempt.id) ?? null, queuePosition: slots.position(attempt.id) };
    },
    onSignal(listener: (signal: AttemptSignal) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    record(attempt: Attempt, entries: NewTranscriptEntry[]): void {
      transcripts.append(attempt, entries);
    },

    /**
     * Applies a state-machine event with its task event; terminal states end the attempt's progress line, timeout and
     * open inbox items, and tell its owner.
     */
    move(attempt: Attempt, event: AttemptEvent, error?: ErrorInfo): Attempt {
      const to = transition(attemptMachine, attempt.status, event);
      const ended = isTerminalState(attemptMachine, to);
      const now = clock.now();
      const updated = unit.transact(() => {
        repo.updateStatus(attempt.id, attempt.status, to, {
          ...(ended ? { endedAt: now } : {}),
          ...(error === undefined ? {} : { error }),
        });
        if (attempt.taskId !== null) {
          recordTaskEvent(db, {
            taskId: attempt.taskId,
            entity: TaskEventEntity.Attempt,
            entityId: attempt.id,
            type: event,
            fromStatus: attempt.status,
            toStatus: to,
            ...(error === undefined ? {} : { payload: { error } }),
            createdAt: now,
          });
        }
        if (ended) inbox.dismissOpen({ attemptId: attempt.id });
        return mustFind(attempt.id);
      });
      // Stopped while waiting for a model slot: it leaves the line.
      if (ended) slots.cancel(attempt.id);
      slots.changed();
      if (ended) {
        progress.delete(attempt.id);
        const session = sessionOf(attempt.id);
        session?.cancelTimeout();
        session?.firstPrompt?.controller.abort();
        if (session !== undefined) session.parked = false;
      }
      log.info({ attemptId: attempt.id, from: attempt.status, to, event }, 'attempt transition');
      publish(updated);
      if (ended) signal('ended', updated);
      return updated;
    },

    /** The session waits for the user: its timeout stops until the input arrives. */
    park(session: LiveSession, attempt: Attempt): void {
      if (session.parked) return;
      session.parked = true;
      session.cancelTimeout();
      slots.changed();
      transcripts.append(attempt, [systemEntry(TranscriptSystemEvent.AwaitingInput)]);
      signal('awaiting_input', attempt);
    },

    /** Sends a message to the session and records it as ours. */
    async send(session: LiveSession, text: string, messageId?: string, images?: readonly PromptImage[]): Promise<void> {
      session.idle = false;
      const attempt = mustFind(session.attemptId);
      assertCheckout(attempt);
      transcripts.append(attempt, [{ kind: TranscriptEntryKind.UserMessage, data: { text } }]);
      const { system } = session.skills.prompt
        ? await session.skills.prompt(session.system ?? '', {
            sessionId: session.sessionId,
            directory: session.directory,
            model: session.model ? `${session.model.providerId}/${session.model.modelId}` : null,
            text,
            execution: true,
            agent: session.agent,
            imageCount: images?.length ?? 0,
            signal: session.permissionStop.signal,
          })
        : { system: session.system };
      if (settings.get('ai.contextEngine')) session.pendingPrompt = { text, images };
      if (session.skills.prompt) assertCheckout(attempt);
      await opencode.prompt({
        ...(messageId === undefined ? {} : { messageId }),
        sessionId: session.sessionId,
        directory: session.directory,
        agent: session.agent,
        efforts: session.efforts,
        ...(session.model === undefined ? {} : { model: session.model }),
        ...(system === undefined ? {} : { system }),
        text,
        ...(images?.length ? { images } : {}),
      });
    },

    async runCommand(
      session: LiveSession,
      text: string,
      { messageId, signal }: { messageId?: string; signal?: AbortSignal } = {},
    ): Promise<void> {
      const attempt = mustFind(session.attemptId);
      assertCheckout(attempt);
      transcripts.append(attempt, [{ kind: TranscriptEntryKind.UserMessage, data: { text } }]);
      const deadline = new AbortController();
      const cancel = clock.schedule(session.timeoutMs, () => deadline.abort(new Error('Session command timed out')));
      try {
        await opencode.runCommand({
          sessionId: session.sessionId,
          directory: session.directory,
          agent: session.agent,
          efforts: session.efforts,
          ...(session.model === undefined ? {} : { model: session.model }),
          text,
          ...(messageId === undefined ? {} : { messageId }),
          signal: signal === undefined ? deadline.signal : AbortSignal.any([signal, deadline.signal]),
        });
      } finally {
        cancel();
      }
    },

    stopSession: (session: LiveSession, signal?: AbortSignal) =>
      opencode.abort({
        sessionId: session.sessionId,
        directory: session.directory,
        ...(signal === undefined ? {} : { signal }),
      }),

    /** Background reactions to events have no caller; an unexpected failure is logged with the attempt. */
    inBackground(attemptId: string, work: () => Promise<void>): void {
      work().catch((err: unknown) => log.error({ err, attemptId }, 'attempt background work failed'));
    },
  };
}
export type AttemptState = ReturnType<typeof createAttemptState>;
