import {
  AppError,
  type AssistantPermissionRequestDTO,
  type BashGrant,
  type DevelopmentAgentDTO,
  DevelopmentRole,
  ErrorCode,
  PermissionDecision,
  PermissionMode,
  SKILL_PERMISSION,
  TranscriptEntryKind,
  TranscriptSystemEvent,
} from '@aw/shared';
import type { Clock } from '../../core/clock.ts';
import type { Logger } from '../../core/logger.ts';
import type { SessionView, TranscriptStore } from '../attempts/index.ts';
import type { ResolvedCheckout } from '../git/index.ts';
import {
  assistantPermissionRules,
  type OpencodeClient,
  type OpencodeEvent,
  OpencodeEventType,
} from '../opencode/index.ts';
import { grantKey, type PermissionReviewer } from '../permissions/index.ts';
import type { SkillRuntime } from '../skills/index.ts';
import type { deliveryApproval } from './assistant.delivery.ts';
import { editPath } from './assistant.edits.ts';
import type { Conversation } from './assistant.repo.ts';
import type { createAssistantUsage } from './assistant.usage.ts';

type Runtime = {
  clock: Clock;
  log: Logger;
  opencode: Pick<OpencodeClient, 'replyPermission'>;
  permissionReviewer: Pick<PermissionReviewer, 'native' | 'remember'>;
};
type Session = {
  usage: Pick<ReturnType<typeof createAssistantUsage>, 'pause' | 'resume' | 'ownsActiveMessage'>;
  transcripts: Pick<TranscriptStore<{ id: string }>, 'append'>;
  get(id: string): Conversation;
  publish(id: string): void;
  verifyWriteDirectory(id: string, turn: PermissionTurn): void;
};
export type PermissionTurn = {
  agent?: DevelopmentAgentDTO | undefined;
  checkout?: ResolvedCheckout;
  filesIdentity?: string;
  skills?: SkillRuntime;
  directory: string;
  intent: string;
  delivery?: Awaited<ReturnType<typeof deliveryApproval>>;
  delegation: AbortController;
};
type Active = { turn: PermissionTurn | null; view: Pick<SessionView, 'permissionCall'> };
type Asked = Extract<OpencodeEvent, { type: typeof OpencodeEventType.PermissionAsked }>;
type Replied = Extract<OpencodeEvent, { type: typeof OpencodeEventType.PermissionReplied }>;
type Review = { event: Asked; turn: PermissionTurn; controller: AbortController; signal: AbortSignal };
type Submission = { reply: PermissionDecision; recorded: boolean; grantDone: PromiseWithResolvers<void> | null };

/** 每个会话只保留一份待答、在审、提交中和本地授权状态。原生事件与脚本询问共用此生命周期。 */
export class AssistantPermissions {
  private readonly id: string;
  private readonly runtime: Runtime;
  private readonly session: Session;
  private readonly pending = new Map<string, AssistantPermissionRequestDTO>();
  private readonly submitting = new Map<AssistantPermissionRequestDTO, Submission>();
  private readonly deciding = new Map<string, AbortController>();
  private readonly grants = new Set<string>();

  constructor(id: string, runtime: Runtime, session: Session) {
    this.id = id;
    this.runtime = runtime;
    this.session = session;
  }

  list() {
    return [...this.pending.values()];
  }

  /** 只有已交给用户的卡片需要处理，正在自动审核的请求不计入待办。 */
  get size() {
    return this.pending.size;
  }

  // 停止回合时原生审批由回合信号取消，已经发出的答复仍由各自的 HTTP 请求结算。
  clearPending() {
    this.pending.clear();
  }

  forgetGrants() {
    this.grants.clear();
  }

  resumeIfIdle() {
    if (!this.size && !this.deciding.size) this.session.usage.resume(this.id);
  }

  recordReview(name: string, reply: PermissionDecision | undefined, reason: string) {
    const action = reply === PermissionDecision.Reject ? '拒绝本次' : reply ? '批准本次' : '询问你';
    const detail = [name, action, reason].join(' · ');
    this.session.transcripts.append({ id: this.id }, [
      { kind: TranscriptEntryKind.System, data: { event: TranscriptSystemEvent.PermissionReview, detail } },
    ]);
  }

  expire(permissionId: string) {
    if (!this.pending.delete(permissionId)) return;
    this.resumeIfIdle();
    this.session.publish(this.id);
  }

  skillAccess() {
    return {
      grants: this.grants,
      expire: (id: string) => this.expire(id),
      ask: (request: AssistantPermissionRequestDTO) => {
        this.session.usage.pause(this.id);
        this.pending.set(request.permissionId, request);
        this.session.transcripts.append({ id: this.id }, [{ kind: TranscriptEntryKind.Permission, data: request }]);
        this.session.publish(this.id);
      },
    };
  }

  handle(c: Conversation, state: Active, event: Asked | Replied) {
    if (event.type === OpencodeEventType.PermissionReplied) return this.replied(event);
    const { turn } = state;
    const { usage } = this.session;
    if (
      !turn ||
      (c.workspaceId && event.directory !== turn.directory) ||
      (event.messageId !== undefined && !usage.ownsActiveMessage(this.id, event.messageId))
    )
      return;
    usage.pause(this.id);
    const { permissionId } = event;
    if (this.deciding.has(permissionId) || this.pending.has(permissionId)) return;
    const controller = new AbortController();
    this.deciding.set(permissionId, controller);
    const signal = AbortSignal.any([controller.signal, turn.delegation.signal]);
    void this.review(c, state, { event, turn, controller, signal })
      .catch((err: unknown) => {
        if (
          signal.aborted ||
          state.turn !== turn ||
          (err instanceof AppError && err.code === ErrorCode.PermissionRequestExpired)
        )
          return;
        this.runtime.log.warn({ err, conversationId: this.id }, 'permission reply failed');
        this.ask(event);
      })
      .finally(() => {
        if (this.deciding.get(permissionId) === controller) this.deciding.delete(permissionId);
        if (state.turn === turn) this.resumeIfIdle();
      });
  }

  private ask(event: Asked, reason?: string, bashGrant: AssistantPermissionRequestDTO['bashGrant'] = null) {
    const { permissionId, permission, patterns } = event;
    this.pending.set(permissionId, {
      permissionId,
      ...(event.callId && { callId: event.callId }),
      ...(permission === 'bash' ? { bashGrant } : {}),
      permission,
      patterns,
      ...(reason ? { reason } : {}),
    });
    this.session.publish(this.id);
  }

  // 原生 once 回执会先关闭卡片，只有同一范围的后续请求需要等本地授权落定。
  private pendingGrant(event: Asked, evidence?: BashGrant) {
    for (const [request, { grantDone }] of this.submitting) {
      if (!grantDone) continue;
      if (evidence) {
        const grant = request.bashGrant;
        if (
          !grant ||
          grant.command !== evidence.command ||
          grant.directory !== evidence.directory ||
          grant.fingerprint !== evidence.fingerprint
        )
          continue;
      } else if (grantKey(request) !== grantKey(event)) continue;
      return grantDone.promise;
    }
  }

  private problem(turn: PermissionTurn, permission: string) {
    if (permission !== 'edit' && permission !== 'bash' && permission !== 'external_directory') return;
    try {
      this.session.verifyWriteDirectory(this.id, turn);
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      return error;
    }
  }

  private async automatic({ event, turn, signal, controller }: Review, reply: PermissionDecision, reason?: string) {
    if (reply !== PermissionDecision.Reject && this.problem(turn, event.permission)) {
      reply = PermissionDecision.Reject;
      reason = '工作目录或分支已变更，请核对后重新发起。';
    }
    if (reason) this.recordReview(event.permission, reply, reason);
    // OpenCode 收到没有说明的拒绝会按用户取消结束本轮。目录边界由应用自动执行，
    // 把原因交给模型，保留原工具的拒绝回执。手动拒绝、授权失效仍按原语义停止。
    const explain = event.permission === 'external_directory' && reply === PermissionDecision.Reject && !reason;
    await this.runtime.opencode.replyPermission({
      permissionId: event.permissionId,
      directory: turn.directory,
      reply,
      ...(explain && {
        message:
          'The path is outside the authorized directory. Explain this access limit to the user. Do not retry or use another tool to reach the path.',
      }),
    });
    // HTTP 与原生事件可能任意一个先到，复用当前审批的取消信号去重。
    if (signal.aborted) return;
    controller.abort();
    this.recordReply(event.permissionId, reply);
  }

  private async review(c: Conversation, state: Active, request: Review) {
    const { turn, event, signal } = request;
    if (turn.agent && turn.agent.role !== DevelopmentRole.Build) {
      await this.automatic(request, PermissionDecision.Reject);
      return;
    }
    if (
      turn.delivery &&
      event.permission === 'edit' &&
      event.patterns.length &&
      event.patterns.every((path) => editPath(turn.directory, path))
    ) {
      await this.automatic(request, PermissionDecision.Once);
      return;
    }
    if (event.permission !== 'bash' && c.permissionMode === PermissionMode.Ask) {
      const saving = this.pendingGrant(event);
      if (saving) {
        await saving;
        if (signal.aborted || state.turn !== turn) return;
      }
    }
    const sessionAllowed = this.grants.has(grantKey(event));
    // 通用助手的自有附件目录允许直接编辑。开发工作区包含用户文件，按会话确认具体路径。
    if (turn.agent && event.permission === 'edit' && c.permissionMode === PermissionMode.Ask && !sessionAllowed)
      return this.ask(event);
    const result = await this.runtime.permissionReviewer.native({
      event,
      loadCall: () => state.view.permissionCall(event.callId, this.runtime.clock, signal),
      directory: turn.directory,
      intent: turn.intent,
      mode: c.permissionMode,
      policy: {
        owner: { conversationId: this.id },
        pendingBashGrant: (grant) => this.pendingGrant(event, grant),
        sessionAllowed,
        mutable: true,
        baselineRules: assistantPermissionRules(),
      },
      parentSignal: turn.delegation.signal,
      signal,
    });
    if (signal.aborted || state.turn !== turn) return;
    if (!result.reply || this.session.get(this.id).permissionMode !== c.permissionMode) {
      if (result.reason) this.recordReview(event.permission, undefined, result.reason);
      return this.ask(event, result.reason, result.bashGrant);
    }
    await this.automatic(request, result.reply, result.reason);
  }

  private replied({ permissionId, reply }: Replied) {
    const controller = this.deciding.get(permissionId);
    const pending = this.pending.get(permissionId);
    const submission = pending && this.submitting.get(pending);
    const automatic = pending ? !submission : controller && !controller.signal.aborted;
    controller?.abort();
    this.expire(permissionId);
    if (automatic) this.recordReply(permissionId, reply);
    // OpenCode 可在 HTTP 返回前继续生成正文。单次答复随事件写入，
    // 会话授权等本地范围保存成功，不能仅凭原生 once 回执推断。
    if (submission && submission.reply !== PermissionDecision.Always && submission.reply === reply) {
      this.recordReply(permissionId, reply, pending);
      submission.recorded = true;
    }
  }

  /** 一次提交占住原卡片。HTTP 成功且会话仍在才记住范围，失败或离开均释放同范围的等待者。 */
  async reply(permissionId: string, reply: PermissionDecision, turn: PermissionTurn | null) {
    const pending = this.pending.get(permissionId);
    if (!pending || this.submitting.has(pending))
      throw new AppError(ErrorCode.NotFound, `No open permission request ${permissionId}`, { permissionId });
    if (!turn) throw new AppError(ErrorCode.PermissionRequestExpired, 'Permission request expired');
    // 失效请求仍需答复原生拒绝，不能让会话一直等用户。脚本在启动前另行复核。
    let problem = reply === PermissionDecision.Reject ? undefined : this.problem(turn, pending.permission);
    if (problem) reply = PermissionDecision.Reject;
    const submission: Submission = {
      reply,
      recorded: false,
      grantDone: reply === PermissionDecision.Always ? Promise.withResolvers<void>() : null,
    };
    this.submitting.set(pending, submission);
    try {
      if (pending.permission === SKILL_PERMISSION) {
        if (!turn.skills) throw new AppError(ErrorCode.PermissionRequestExpired, 'Skill request expired');
        problem = turn.skills.reply(permissionId, reply);
        if (problem) reply = PermissionDecision.Reject;
      } else {
        await this.runtime.opencode.replyPermission({
          permissionId,
          directory: turn.directory,
          reply: reply === PermissionDecision.Always ? PermissionDecision.Once : reply,
        });
      }
      // 等待原生答复期间对话可能已删除，不得重新创建其历史或保存授权。
      const c = this.session.get(this.id);
      this.expire(permissionId);
      if (reply === PermissionDecision.Always && pending.permission !== SKILL_PERMISSION) {
        // HTTP 返回前原生单次许可可能已生效。若目标已变，只保留这一次的事实。
        problem = this.problem(turn, pending.permission);
        if (problem) reply = PermissionDecision.Once;
        else if (pending.bashGrant)
          this.runtime.permissionReviewer.remember('conversationId', this.id, pending.bashGrant);
        else if (pending.permission !== 'bash') this.grants.add(grantKey(pending));
      }
      const accepted =
        reply === PermissionDecision.Always && pending.permission === 'bash' && !pending.bashGrant
          ? PermissionDecision.Once
          : reply;
      if (!submission.recorded) this.recordReply(permissionId, accepted, pending);
      if (problem) throw problem;
      return c;
    } catch (error) {
      if (error instanceof AppError && error.code === ErrorCode.PermissionRequestExpired) this.expire(permissionId);
      throw error;
    } finally {
      this.submitting.delete(pending);
      submission.grantDone?.resolve();
    }
  }

  private recordReply(permissionId: string, reply: PermissionDecision, request?: AssistantPermissionRequestDTO) {
    const grant = request?.bashGrant;
    const data = {
      permissionId,
      reply,
      automatic: !request,
      ...(grant && { command: grant.command, directory: grant.directory }),
    };
    try {
      this.session.transcripts.append({ id: this.id }, [{ kind: TranscriptEntryKind.PermissionReply, data }]);
    } catch (error) {
      if (!(error instanceof Error && 'syscall' in error)) throw error;
      // 原生请求已处理。保留原申请、显示结果未知，不能为补写历史而重新请求权限。
      this.runtime.log.error(
        { err: error, conversationId: this.id, permissionId },
        'could not append permission reply',
      );
    }
  }
}
