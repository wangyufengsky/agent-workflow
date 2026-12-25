import { randomUUID } from 'node:crypto';
import {
  AppError,
  type AssistantConversationDTO,
  type AttachmentDTO,
  AttachmentOwnerKind,
  ErrorCode,
  type TranscriptEntry,
  TranscriptEntryKind,
  type TranscriptPage,
} from '@aw/shared';
import type { Clock } from '../../core/clock.ts';
import type { UnitOfWork } from '../../core/db/unit-of-work.ts';
import type { AttachmentsService } from '../attachments/index.ts';
import type { TranscriptStore } from '../attempts/index.ts';
import { CONTEXT_OVERFLOW_ERROR } from '../opencode/index.ts';
import { continuationContext } from './assistant.continuation-context.ts';
import type { AssistantRepo, Conversation } from './assistant.repo.ts';

export type ContinuationDeps = {
  unit: UnitOfWork;
  clock: Clock;
  attachments: AttachmentsService;
  transcripts: TranscriptStore<{ id: string }>;
  repo: AssistantRepo;
  get(id: string): Conversation;
  publish(id: string): AssistantConversationDTO;
  toDto(c: Conversation): AssistantConversationDTO;
};

/** 用户发起的独立续接只带走有效历史和已选附件。源会话的原生权限、确认和待发消息留在原处。 */
export function createContinuations(
  { repo, clock, unit, attachments, transcripts, get, publish, toDto }: ContinuationDeps,
  idle: (id: string) => void,
  effective: (source: Conversation) => (seq: number) => boolean,
) {
  function listAttachments(id: string): AttachmentDTO[] {
    get(id);
    return attachments.listByOwner({ kind: AttachmentOwnerKind.AssistantMessage, id });
  }
  // 转发和续接都只能选当前会话已持有的附件。
  function assertOwnAttachments(id: string, attachmentIds: readonly string[]): void {
    const own = new Set(listAttachments(id).map((a) => a.id));
    const foreign = attachmentIds.filter((key) => !own.has(key));
    if (foreign.length > 0)
      throw new AppError(ErrorCode.AttachmentNotFound, 'Not attachments of this conversation', { ids: foreign });
  }

  return {
    listAttachments,
    assertOwnAttachments,
    async continueConversation({
      id,
      requestId,
      attachmentIds,
    }: {
      id: string;
      requestId: string;
      attachmentIds: string[];
    }): Promise<AssistantConversationDTO> {
      const priorRequest = () => {
        const existing = repo.findContinuationByRequest(requestId);
        if (existing !== undefined) {
          if (existing.sourceConversationId !== id)
            throw new AppError(ErrorCode.ValidationFailed, 'Request belongs to another source');
          return toDto(get(existing.conversationId));
        }
        return undefined;
      };
      const existing = priorRequest();
      if (existing !== undefined) return existing;
      const availableSource = () => {
        const source = get(id);
        idle(id);
        return source;
      };
      const original = availableSource();
      assertOwnAttachments(id, attachmentIds);
      const snapshot: TranscriptEntry[] = [];
      let afterSeq = 0;
      try {
        for await (const entry of transcripts.snapshot(original)) {
          afterSeq = entry.seq;
          if (
            entry.kind === TranscriptEntryKind.UserMessage ||
            entry.kind === TranscriptEntryKind.Text ||
            entry.kind === TranscriptEntryKind.EntityRef ||
            entry.kind === TranscriptEntryKind.Error
          )
            snapshot.push(entry);
        }
      } catch (err) {
        // 源对话在文件打开前被删除时，返回对话已删除的领域错误。
        get(id);
        throw err;
      }
      const concurrent = priorRequest();
      if (concurrent !== undefined) return concurrent;
      // 异步读取只固定历史上界。落库前按当前角色、模型与撤销范围续接，不能拿旧历史换到另一工作区。
      const source = availableSource();
      if (source.workspaceId !== original.workspaceId || source.projectId !== original.projectId)
        throw new AppError(ErrorCode.AssistantWorkspaceUnavailable, 'The source workspace changed during handoff');
      const previous = repo.findContinuation(id);
      const include = effective(source);
      const entries = source.workspaceId ? snapshot.filter((entry) => include(entry.seq)) : snapshot;
      const handoff = continuationContext(entries, previous?.handoffText);
      const lastUserIndex = entries.findLastIndex((entry) => entry.kind === TranscriptEntryKind.UserMessage);
      const lastUser = entries[lastUserIndex];
      const overflow =
        lastUserIndex >= 0 &&
        entries
          .slice(lastUserIndex + 1)
          .some(
            (entry) =>
              entry.kind === TranscriptEntryKind.Error &&
              entry.data.details?.opencodeErrorName === CONTEXT_OVERFLOW_ERROR &&
              entry.data.details.assistantTurnSource !== 'app',
          );
      const draftText =
        overflow && lastUser?.kind === TranscriptEntryKind.UserMessage
          ? lastUser.data.text
          : lastUserIndex < 0
            ? (previous?.draftText ?? null)
            : null;
      const now = clock.now();
      const childId = randomUUID();
      unit.transact(() => {
        repo.insertConversation({
          id: childId,
          title: source.title,
          model: source.model,
          variant: source.variant,
          projectId: source.projectId,
          workspaceId: source.workspaceId,
          agentId: source.agentId,
          opencodeSessionId: null,
          isolated: true,
          retiredSessionId: null,
          createdAt: now,
          updatedAt: now,
        });
        repo.insertContinuation({
          conversationId: childId,
          sourceConversationId: id,
          requestId,
          cutoffSeq: afterSeq,
          handoffText: handoff.text,
          handoffKind: handoff.kind,
          attachmentIds,
          draftText,
          createdAt: now,
          consumedAt: null,
        });
        attachments.bind({ kind: AttachmentOwnerKind.AssistantMessage, id: childId }, attachmentIds, source.projectId);
      });
      return publish(childId);
    },

    continuationHistory(id: string, afterSeq: number): TranscriptPage {
      get(id);
      const continuation = repo.findContinuation(id);
      if (continuation === undefined) throw new AppError(ErrorCode.NotFound, 'Conversation has no source');
      const source = get(continuation.sourceConversationId);
      return transcripts.read(source, Math.min(afterSeq, continuation.cutoffSeq), true, continuation.cutoffSeq);
    },
  };
}
