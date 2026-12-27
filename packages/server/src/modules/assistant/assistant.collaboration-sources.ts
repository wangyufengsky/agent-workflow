import {
  AppError,
  askFromConversationOp,
  askKnowledgeOp,
  type CollaborationDTO,
  collaborationSourceOp,
  createDeckFromConversationOp,
  createDeckOp,
  EntityKind,
  ErrorCode,
  listCollaborationsOp,
  type TransferSource,
} from '@aw/shared';
import { implement, type OperationImpl } from '../../core/operations/operations.ts';
import type { DecksService } from '../decks/index.ts';
import type { KnowledgeService } from '../knowledge/index.ts';
import { collaborationRepo, type Kind } from './assistant.collaboration-sources.repo.ts';
import { operationTarget } from './assistant.operation-target.ts';
import type { AssistantService, AssistantServiceDeps } from './assistant.service.ts';
import { selectedMessages } from './assistant.transfers.ts';

type Deps = Pick<AssistantServiceDeps, 'db' | 'slots' | 'log'> & { knowledge: KnowledgeService; decks: DecksService };
type Origin = Pick<TransferSource, 'id' | 'seq'> & { onCreated?: (entityId: string) => void };

export function createCollaborationSources(
  { db, knowledge, decks: presentations, log }: Deps,
  assistant: AssistantService,
  researching: (id: string, out: unknown) => unknown,
) {
  const repo = collaborationRepo(db);
  function sourceHistory<T>(conversationId: string, action: () => T): T {
    try {
      return action();
    } catch (err) {
      if (!(err instanceof Error && 'syscall' in err)) throw err;
      log.error({ err, conversationId }, 'Could not record collaboration in the source transcript');
      throw new AppError(ErrorCode.AssistantSourceWriteFailed, 'Could not update the source conversation');
    }
  }

  function linkCreation(origin: Origin, kind: typeof EntityKind.Deck | typeof EntityKind.KnowledgeConversation) {
    // 首次取号可能需要读取整份历史，在取材和写事务前预读。事务内复查来源和最新序号。
    sourceHistory(origin.id, () => assistant.nextTranscriptSeq(origin.id));
    return (entity: { id: string; title: string }) => {
      const next = assistant.nextTranscriptSeq(origin.id);
      repo.addSource({ kind, id: entity.id, conversationId: origin.id, seq: origin.seq ?? next });
      origin.onCreated?.(entity.id);
      const operation = kind === EntityKind.Deck ? createDeckOp : askKnowledgeOp;
      // 仅在最后追加一条引用，失败时让对象、轮次、执行与来源一起回滚。
      sourceHistory(origin.id, () => assistant.recordProduced(origin.id, operation, entity, origin.seq));
    };
  }
  function source(kind: Kind, id: string) {
    const known = repo.source(kind, id);
    if (known) return known;
    assistant.refreshSources();
    const origin = repo.source(kind, id);
    if (origin) return origin;
    const linked = kind === EntityKind.Task && repo.linkedTask(id);
    return linked ? { conversationId: linked.conversationId, seq: null, available: true } : null;
  }
  const operations = [
    implement(listCollaborationsOp, ({ id, query }) => {
      const term = query?.toLowerCase();
      const work: CollaborationDTO[] = assistant.work.list(id ? [id] : undefined, !!id);
      const specialists = id && assistant.specialistWork(id);
      if (specialists) {
        for (const item of work)
          if (item.kind === EntityKind.GitReview) item.processSeq = specialists.reviews.get(item.id);
        work.push(...specialists.items);
      }
      const items = work.filter(
        (item) =>
          !term || item.title.toLowerCase().includes(term) || ('key' in item && item.key.toLowerCase().includes(term)),
      );
      const messages = id ? repo.messages(id) : [];
      return { items: items.sort((a, b) => b.updatedAt - a.updatedAt), ...(messages.length && { messages }) };
    }),
    implement(collaborationSourceOp, ({ id, kind }) => ({ source: source(kind, id) })),
    implement(askFromConversationOp, async ({ source, question }) => {
      sourceHistory(source.id, () => selectedMessages(assistant, source));
      const input = await operationTarget(
        db,
        assistant.development,
        presentations,
        assistant.recordOf(source.id),
        askKnowledgeOp,
        question,
      );
      const result = await knowledge.ask(
        askKnowledgeOp.input.parse(input),
        linkCreation(source, EntityKind.KnowledgeConversation),
      );
      researching(source.id, result);
      return result;
    }),
    implement(createDeckFromConversationOp, async ({ source, deck }) => {
      sourceHistory(source.id, () => selectedMessages(assistant, source));
      const input = await operationTarget(
        db,
        assistant.development,
        presentations,
        assistant.recordOf(source.id),
        createDeckOp,
        deck,
      );
      return presentations.create(createDeckOp.input.parse(input), linkCreation(source, EntityKind.Deck));
    }),
  ];

  // 模型已通过原工具的风险判定，来源只取自服务端会话与本轮消息。
  function linkedTool(impl: OperationImpl, origin: Origin) {
    if (impl.contract.id === createDeckOp.id)
      return implement(createDeckOp, (deck, execution) =>
        presentations.create(deck, linkCreation(origin, EntityKind.Deck), execution),
      );
    if (impl.contract.id === askKnowledgeOp.id)
      return implement(askKnowledgeOp, (question, execution) =>
        knowledge.ask(
          { ...question, permissionMode: assistant.permissionMode(origin.id) },
          linkCreation(origin, EntityKind.KnowledgeConversation),
          execution,
        ),
      );
  }
  return { operations, linkedTool };
}
