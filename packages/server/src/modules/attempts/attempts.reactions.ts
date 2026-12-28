import { PromptName, type Prompts, renderTemplate } from '@aw/builtin';
import type { BashGrant } from '@aw/shared';
import {
  ACTIVE_ATTEMPT_STATUSES,
  AppError,
  ATTEMPT_MAX_NUDGES,
  ATTEMPT_SUBMIT_TOOL,
  AttemptEvent,
  AttemptKind,
  AttemptStatus,
  ErrorCode,
  InboxKind,
  isDesignAttemptKind,
  MCP_TOOL_PREFIX,
  McpToolName,
  PermissionDecision,
  PermissionMode,
  TranscriptSystemEvent,
} from '@aw/shared';
import type { Clock } from '../../core/clock.ts';
import type { Logger } from '../../core/logger.ts';
import type { ModelSlots } from '../model-slots/index.ts';
import {
  CONTEXT_OVERFLOW_ERROR,
  type ContextCompactions,
  createMessageId,
  describeOpencodeError,
  MESSAGE_ABORTED_ERROR,
  type OpencodeClient,
  type OpencodeEvent,
  OpencodeEventType,
  ToolCallStatus,
} from '../opencode/index.ts';
import {
  grantKey,
  type PermissionReviewer,
  type ReadonlyPermissionPolicy,
  type TaskPermissionPolicy,
} from '../permissions/index.ts';
import type { Attempt } from './attempts.repo.ts';
import { type AttemptState, errorOf, type LiveSession, systemEntry } from './attempts.state.ts';

type ToolEvent = Extract<OpencodeEvent, { type: typeof OpencodeEventType.Tool }>;
type PermissionEvent = Extract<OpencodeEvent, { type: typeof OpencodeEventType.PermissionAsked }>;

/**
 * The session protocol's end conditions that come from opencode (12 §4.2): idle with an open blocking question
 * (wait for the user), idle with answers to deliver, idle without a result (nudge, then ATTEMPT_NO_RESULT), session
 * errors, timeouts and a lost runtime. Permission requests become inbox items. While opencode retries a failed model
 * request the attempt waits for the model service without its timeout running, so an unreachable service costs no
 * retry budget (D163). A reply the model service stalled on is stopped instead, with the attempt's timeout running,
 * and the session is asked to continue in shorter tool calls (D217). Also turns every session event into transcript
 * entries and token usage.
 */
export function watchSessions(
  state: AttemptState,
  deps: {
    settings: { get(key: 'ai.contextEngine'): boolean };
    taskPolicy(id: string): TaskPermissionPolicy;
    readonlyPolicy(kind: AttemptKind, id: string): ReadonlyPermissionPolicy | undefined;
    permissionReviewer: PermissionReviewer;
    opencode: OpencodeClient;
    compactions: ContextCompactions;
    prompts: Prompts;
    clock: Clock;
    slots: Pick<ModelSlots, 'changed'>;
    log: Logger;
  },
  isLocal: (id: string) => boolean,
) {
  const { repo, live, mustFind, move, record } = state;

  async function send(attempt: Attempt, session: LiveSession, text: string): Promise<void> {
    try {
      await state.send(session, text);
    } catch (err) {
      const current = mustFind(attempt.id);
      if (current.status === AttemptStatus.Running) move(current, AttemptEvent.SessionError, errorOf(err));
    }
  }

  function stopForBudget(attempt: Attempt, session: LiveSession): void {
    move(attempt, AttemptEvent.SessionError, {
      code: ErrorCode.AttemptContextBudget,
      message: session.recovery
        ? 'Session exceeded the context budget during recovery'
        : 'Request exceeded the model context budget before sending',
    });
    state.releaseSession(session);
  }

  /** 登记本身就是停止的依据。此时结束也能取消正在等待的开始命令，避免它再派发首条提示。 */
  function blockContext(sessionId: string, attemptId: string): void {
    const session = live.get(sessionId);
    if (session?.attemptId !== attemptId) return;
    const attempt = mustFind(attemptId);
    if (attempt.status !== AttemptStatus.Running) return;
    session.budgetBlocked = true;
    if (state.waitsForUser(attemptId)) state.park(session, attempt);
    else stopForBudget(attempt, session);
  }

  async function onIdle(attempt: Attempt, session: LiveSession): Promise<void> {
    session.idle = true;
    if (state.waitsForUser(attempt.id)) {
      state.park(session, attempt);
      return;
    }
    if (session.budgetBlocked) return stopForBudget(attempt, session);
    if (session.nativeReason && session.contextModel && deps.settings.get('ai.contextEngine')) {
      await recover(attempt, session, session.contextModel);
      return;
    }
    if (session.contextOverflow) {
      if (session.contextModel) {
        if (session.recovery || !deps.settings.get('ai.contextEngine'))
          return blockContext(session.sessionId, attempt.id);
        await recover(attempt, session, session.contextModel);
      } else {
        failSession(attempt, session, session.contextOverflow);
        state.releaseSession(session);
      }
      return;
    }
    const { stall } = session;
    if (stall !== null) {
      stall.idled = true;
      await stall.stopped;
      stall.continued = true;
    }
    const messages = session.pendingAnswers.splice(0);
    if (messages.length > 0 && session.designContinuation) messages.push(session.designContinuation.prompt);
    if (stall !== null) messages.unshift(deps.prompts[PromptName.ModelStalled]);
    if (messages.length > 0) {
      await send(attempt, session, messages.join('\n\n'));
      return;
    }
    if (attempt.nudges >= ATTEMPT_MAX_NUDGES) {
      if (session.designContinuation) {
        state.inbox.create({
          kind: InboxKind.Question,
          attemptId: attempt.id,
          nodeId: null,
          taskId: null,
          title: session.designContinuation.title,
          payload: { continueDesign: true, blocking: true },
        });
        state.park(session, attempt);
        return;
      }
      move(attempt, AttemptEvent.NoResult, {
        code: ErrorCode.AttemptNoResult,
        message: 'Session went idle without submitting a result',
      });
      // The session is already idle, so no later idle event would release it.
      state.releaseSession(session);
      return;
    }
    repo.incrementNudges(attempt.id);
    state.publish(mustFind(attempt.id));
    record(attempt, [systemEntry(TranscriptSystemEvent.Nudged)]);
    await send(
      attempt,
      session,
      session.designContinuation?.prompt ??
        renderTemplate(deps.prompts[PromptName.Nudge], {
          submitTool:
            session.submitTool === null
              ? 'the submission tool named in your instructions'
              : `\`${MCP_TOOL_PREFIX}${session.submitTool}\``,
        }),
    );
  }

  /** 提交工具已经返回，停止本轮生成后在原会话执行结束命令。 */
  async function runEndCommand(attempt: Attempt, session: LiveSession, command: string): Promise<void> {
    try {
      await state.stopSession(session);
      if (live.get(session.sessionId) === session) await state.runCommand(session, command);
    } catch (err) {
      if (!(err instanceof AppError)) throw err;
      deps.log.warn({ err, attemptId: attempt.id }, 'session end command failed');
      if (live.get(session.sessionId) === session) {
        record(attempt, [systemEntry(TranscriptSystemEvent.SessionEndCommandFailed)]);
        await state.stopSession(session);
      }
    } finally {
      state.releaseSession(session);
    }
  }

  function finishSubmitted(attempt: Attempt, session: LiveSession): void {
    session.stopAfterSubmit = false;
    record(attempt, [systemEntry(TranscriptSystemEvent.ResultSubmitted)]);
    const command = session.endCommand;
    if (command === null) {
      state.inBackground(attempt.id, () => state.stopSession(session));
    } else {
      session.finishingCommand = true;
      state.inBackground(attempt.id, () => runEndCommand(attempt, session, command));
    }
  }

  /** Stops the session once the accepted submit call has returned, so its result still reaches the transcript. */
  function onToolEvent(attempt: Attempt, session: LiveSession, event: ToolEvent): void {
    const isSubmit =
      event.tool === `${MCP_TOOL_PREFIX}${ATTEMPT_SUBMIT_TOOL[attempt.kind]}` ||
      (attempt.kind === AttemptKind.Execute && event.tool === `${MCP_TOOL_PREFIX}${McpToolName.BrowserSubmitReport}`);
    const finished = event.status === ToolCallStatus.Completed || event.status === ToolCallStatus.Error;
    if (session.stopAfterSubmit && isSubmit && finished) finishSubmitted(attempt, session);
  }

  /** 完全访问仍按请求读取当前档位。原生答复不占人工等待，也不重置本次尝试的计时。 */
  function routePermission(attempt: Attempt, session: LiveSession, event: PermissionEvent) {
    if (session.seenPermissions.has(event.permissionId)) return;
    session.seenPermissions.add(event.permissionId);
    const taskId = attempt.taskId;
    const currentPolicy = () =>
      taskId === null ? deps.readonlyPolicy(attempt.kind, attempt.id) : { ...deps.taskPolicy(taskId), taskId };
    const policy = currentPolicy();
    const direct = (taskId !== null || attempt.kind === AttemptKind.GitReview) && policy?.mode === PermissionMode.Full;
    const showWait = () => {
      record(attempt, session.view.toEntries(event));
      if (attempt.status === AttemptStatus.Running) state.park(session, attempt);
    };
    if (!policy) {
      onPermission(attempt, event);
      showWait();
      return;
    }
    if (!direct) showWait();
    const outstanding = session.deciding;
    const ticket = { controller: new AbortController(), waiting: !direct };
    outstanding.set(event.permissionId, ticket);
    const signal = AbortSignal.any([ticket.controller.signal, session.permissionStop.signal]);
    const ask = (reason?: string, grant?: BashGrant | null) => {
      onPermission(attempt, event, reason, grant);
      if (direct) showWait();
    };
    const decide = async () => {
      const decision = deps.permissionReviewer.native({
        event,
        loadCall: () => session.view.permissionCall(event.callId, deps.clock, signal),
        directory: session.directory,
        intent: policy.intent,
        mode: policy.mode,
        parentSignal: session.permissionStop.signal,
        signal,
        policy:
          'canReadFile' in policy
            ? policy
            : {
                owner: { taskId: policy.taskId, projectId: attempt.projectId },
                sessionAllowed: session.grants.has(grantKey(event)),
                checkCommand: policy.checkCommand,
                mutable: attempt.permissionBaseline !== null,
                baselineRules: attempt.permissionBaseline ?? [],
              },
      });
      const result = decision instanceof Promise ? await decision : decision;
      if (signal.aborted) return;
      if (result.reply && result.reply !== PermissionDecision.Reject) state.assertCheckout(attempt);
      if (result.reason)
        record(attempt, [
          systemEntry(
            TranscriptSystemEvent.PermissionReview,
            [
              event.permission,
              result.reply && currentPolicy()?.mode === policy.mode ? '批准本次' : '询问你',
              result.reason,
            ].join(' · '),
          ),
        ]);
      if (result.reply === undefined || currentPolicy()?.mode !== policy.mode) {
        ask(result.reason, result.bashGrant);
        return;
      }
      await deps.opencode.replyPermission({
        permissionId: event.permissionId,
        directory: event.directory,
        reply: result.reply,
      });
    };
    void decide()
      .catch((err: unknown) => {
        if (signal.aborted || (err instanceof AppError && err.code === ErrorCode.PermissionRequestExpired)) return;
        deps.log.warn({ err, attemptId: attempt.id }, 'permission response failed');
        ask();
      })
      .finally(() => {
        if (outstanding.get(event.permissionId) === ticket) outstanding.delete(event.permissionId);
        if (!session.permissionStop.signal.aborted) resume(session);
      });
  }
  function onPermission(attempt: Attempt, event: PermissionEvent, reason?: string, bashGrant?: BashGrant | null): void {
    state.inbox.create({
      kind: InboxKind.Permission,
      taskId: attempt.taskId,
      nodeId: attempt.nodeId,
      attemptId: attempt.id,
      title: `${event.permission} ${event.patterns.join(' ')}`.trim(),
      payload: {
        opencodePermissionId: event.permissionId,
        sessionId: event.sessionId,
        directory: event.directory,
        permission: event.permission,
        patterns: event.patterns,
        ...(event.permission === 'bash' &&
        (attempt.taskId !== null || attempt.kind === AttemptKind.Research || isDesignAttemptKind(attempt.kind))
          ? {
              bashGrant: bashGrant ?? null,
              projectGrantAvailable: attempt.taskId !== null && attempt.projectId !== null,
            }
          : {}),
        ...(reason ? { reason } : {}),
      },
    });
  }

  /**
   * Whether `event` belongs to the reply stopped after a stall (D217): its abort error, and idle events after the first
   * until the continuation reports busy (opencode may report an aborted turn's end more than once, and late).
   */
  function endsStoppedReply(stall: NonNullable<LiveSession['stall']>, event: OpencodeEvent): boolean {
    if (event.type === OpencodeEventType.Error) return event.error?.name === MESSAGE_ABORTED_ERROR;
    if (event.type === OpencodeEventType.Idle) return stall.idled;
    return false;
  }

  /** Runs the attempt's timeout for `ms` from now. */
  function arm(session: LiveSession, ms: number): void {
    session.timeoutAt = deps.clock.now() + ms;
    session.cancelTimeout = deps.clock.schedule(ms, () => timeOut(session.attemptId));
  }

  /** opencode waits to retry a failed model request: that time is the model service's, not the attempt's. */
  function waitForModel(session: LiveSession): void {
    if (session.parked || session.modelWaitLeftMs !== null) return;
    session.cancelTimeout();
    session.modelWaitLeftMs = session.timeoutAt - deps.clock.now();
    deps.slots.changed();
  }

  /** The session sends a request again or makes progress: the timeout goes on with what was left. */
  function modelAnswering(session: LiveSession): void {
    if (session.modelWaitLeftMs === null) return;
    arm(session, session.modelWaitLeftMs);
    session.modelWaitLeftMs = null;
    deps.slots.changed();
  }

  function interruptActive(runtimeLost = false): void {
    for (const attempt of repo.listByStatus(ACTIVE_ATTEMPT_STATUSES)) {
      if (runtimeLost && isLocal(attempt.id)) continue;
      // 设计队列与增量工作区由当前运行持有；重启后按已保存章节恢复。
      if (
        attempt.status === AttemptStatus.Running &&
        !isDesignAttemptKind(attempt.kind) &&
        state.waitsForAnswer(attempt.id)
      )
        continue;
      record(attempt, [systemEntry(TranscriptSystemEvent.RuntimeLost)]);
      move(attempt, AttemptEvent.RuntimeLost);
    }
    for (const session of [...live.values()]) {
      session.cancelTimeout();
      state.releaseSession(session);
    }
  }

  function failSession(
    attempt: Attempt,
    session: LiveSession,
    event: NonNullable<LiveSession['contextOverflow']>,
  ): void {
    record(attempt, session.view.toEntries(event));
    move(attempt, AttemptEvent.SessionError, {
      code: ErrorCode.AttemptSessionError,
      message: describeOpencodeError(event.error),
      ...(event.error === undefined ? {} : { details: { error: event.error } }),
    });
  }

  async function recover(attempt: Attempt, session: LiveSession, model: NonNullable<LiveSession['contextModel']>) {
    const { sessionId, directory } = session;
    const signal = session.delegation.signal;
    const failure = session.nativeReason;
    delete session.nativeReason;
    session.recovery = { phase: 'compacting' };
    session.contextOverflow = null;
    deps.log.info({ attemptId: attempt.id, sessionId }, 'context overflow recovery started');
    try {
      // V1 在失败的 runner 退出前已发布 idle，续跑要等它释放。
      await state.stopSession(session, signal);
      if (signal.aborted) return;
      const native = await deps.compactions.whileIdle(
        {
          sessionId,
          directory,
          model,
          parentSignal: signal,
          owner: { kind: 'attempt', id: attempt.id, taskId: attempt.taskId },
          trigger: 'auto',
          recovery: true,
        },
        failure,
      );
      if (signal.aborted) return;
      if (!deps.settings.get('ai.contextEngine')) return blockContext(sessionId, attempt.id);
      // V1 按消息 ID 排序。续跑消息必须在原生摘要写入之后分配。
      const messageId = createMessageId(deps.clock.now());
      session.recovery = { phase: 'resuming', messageId };
      session.contextOverflow = null;
      const unsent = failure && native?.retainedInput === false ? session.pendingPrompt : undefined;
      const continuation = [
        unsent?.text ?? session.designContinuation?.prompt ?? 'Continue the original task from the compacted context.',
        ...session.pendingAnswers.splice(0),
      ];
      await state.send(session, continuation.join('\n\n'), messageId, unsent?.images);
      deps.log.info({ attemptId: attempt.id, sessionId }, 'context overflow recovery continued');
    } catch (err) {
      if (signal.aborted) return;
      deps.log.warn({ err, attemptId: attempt.id, sessionId }, 'context overflow recovery failed');
      if (err instanceof AppError && err.code === ErrorCode.OpencodeRequestFailed) {
        failSession(attempt, session, {
          type: OpencodeEventType.Error,
          sessionId,
          error: { name: 'ContextCompactionError', data: { message: err.message } },
        });
        state.releaseSession(session);
      } else blockContext(sessionId, attempt.id);
    }
  }

  function onEvent(event: OpencodeEvent): void {
    if (event.type === OpencodeEventType.RuntimeLost) {
      interruptActive(true);
      return;
    }
    const session = live.get(event.sessionId);
    if (session === undefined) return;
    if (session.stall !== null && endsStoppedReply(session.stall, event)) return;
    const attempt = mustFind(session.attemptId);
    const running = attempt.status === AttemptStatus.Running;
    // 命令请求单独处理失败。开始命令的迟到事件按顺序先于首条任务消息，结束命令发生在提交之后。
    if (event.type === OpencodeEventType.Error && (!running || session.firstPrompt !== null)) return;
    // 原生摘要的正文、错误与空闲都属于 summarize 调用，续作首条消息才恢复业务事件。
    if (running && session.recovery?.phase === 'compacting') return;
    if (event.type !== OpencodeEventType.Error && event.type !== OpencodeEventType.PermissionAsked)
      record(attempt, session.view.toEntries(event));
    if (running && session.firstPrompt === null) {
      if (event.type === OpencodeEventType.Retry) waitForModel(session);
      else modelAnswering(session);
    }
    if (event.type === OpencodeEventType.Busy && session.stall?.continued === true) session.stall = null;
    switch (event.type) {
      case OpencodeEventType.StepFinished:
        repo.addUsage(attempt.id, { ...event.tokens, cost: event.cost });
        return;
      case OpencodeEventType.Message:
        if (
          session.recovery?.phase === 'resuming' &&
          (event.messageId === session.recovery.messageId || event.parentMessageId === session.recovery.messageId)
        )
          session.recovery.phase = 'spent';
        if (event.messageId === session.firstPrompt?.messageId) session.firstPrompt = null;
        return;
      case OpencodeEventType.Compacted:
        session.contextOverflow = null;
        return;
      case OpencodeEventType.Idle:
        if (session.finishingCommand) return;
        if (running) {
          if (session.firstPrompt !== null || session.recovery?.phase === 'resuming') return;
          state.inBackground(attempt.id, () => onIdle(attempt, session));
        } else if (session.stopAfterSubmit && session.endCommand !== null) {
          finishSubmitted(attempt, session);
        } else state.releaseSession(session);
        return;
      case OpencodeEventType.Error:
        if (session.budgetBlocked || session.nativeReason || session.recovery?.phase === 'resuming') return;
        // OpenCode emits this before trying compaction. Keep the attempt active until recovery or idle.
        if (event.error?.name === CONTEXT_OVERFLOW_ERROR) {
          if (session.contextOverflow === null) {
            record(attempt, [systemEntry(TranscriptSystemEvent.ContextOverflow, describeOpencodeError(event.error))]);
          }
          session.contextOverflow = event;
        } else failSession(attempt, session, event);
        return;
      case OpencodeEventType.Stalled: {
        if (!running || session.firstPrompt !== null || session.stall !== null) return;
        // opencode would send the whole request again and stall the same way: stop it and ask for shorter calls.
        const stopped = state.stopSession(session);
        session.stall = { stopped, idled: false, continued: false };
        state.inBackground(attempt.id, () => stopped);
        return;
      }
      case OpencodeEventType.Tool:
        onToolEvent(attempt, session, event);
        return;
      case OpencodeEventType.PermissionAsked:
        if (running || session.finishingCommand) routePermission(attempt, session, event);
        return;
      case OpencodeEventType.PermissionReplied:
        session.deciding.get(event.permissionId)?.controller.abort();
        session.deciding.delete(event.permissionId);
        if (session.replyingPermissions.has(event.permissionId)) {
          session.replyingPermissions.set(event.permissionId, event.reply);
          return;
        }
        state.inbox.completePermission(attempt.id, event.permissionId, event.reply);
        if (running) resume(session);
        return;
      default:
        return;
    }
  }

  /** `attempt.timeoutMinutes` passed while running: stop the session and fail. */
  function timeOut(attemptId: string): void {
    const attempt = mustFind(attemptId);
    if (attempt.status !== AttemptStatus.Running) return;
    record(attempt, [systemEntry(TranscriptSystemEvent.TimedOut)]);
    move(attempt, AttemptEvent.Timeout, { code: ErrorCode.AttemptTimeout, message: 'Attempt timed out' });
    const session = state.sessionOf(attemptId);
    if (session !== undefined) state.inBackground(attemptId, () => state.stopSession(session));
  }

  deps.opencode.subscribe(onEvent);

  /**
   * The user answered or decided: once the session waits for nothing else it resumes. If its turn already ended,
   * that idle is handled now (queued answers go out); otherwise the turn's own end will be.
   */
  function resume(session: LiveSession): void {
    if (!session.parked || state.waitsForUser(session.attemptId)) return;
    if (session.budgetBlocked) {
      stopForBudget(mustFind(session.attemptId), session);
      return;
    }
    session.parked = false;
    if (session.firstPrompt?.messageId !== null) arm(session, session.timeoutMs);
    deps.slots.changed();
    const attempt = mustFind(session.attemptId);
    state.signal('input_answered', attempt);
    if (session.idle) state.inBackground(attempt.id, () => onIdle(attempt, session));
  }
  return { arm, timeOut, interruptActive, resume, blockContext };
}
