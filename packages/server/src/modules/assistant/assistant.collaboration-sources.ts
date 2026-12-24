import {
  AppError,
  AssistantTurnStatus,
  askFromConversationOp,
  askKnowledgeOp,
  type CollaborationDTO,
  collaborationSourceOp,
  createDeckFromConversationOp,
  createDeckOp,
  deckRunKindOf,
  deckStatusOf,
  EntityKind,
  ErrorCode,
  errorInfoSchema,
  InboxKind,
  KnowledgeTurnStatus,
  knowledgeTurnStatusOf,
  listCollaborationsOp,
  NodeStatus,
  questionPayloadSchema,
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
type Source = { conversationId: string; seq: number | null };
function positionOf(sources: Map<string, Source>, id: string) {
  const source = sources.get(id);
  if (!source) throw new Error('Missing collaboration source');
  return source;
}
const problem = (error: string | null) => (error === null ? null : errorInfoSchema.parse(JSON.parse(error)).code);
const working = new Set<NodeStatus>([
  NodeStatus.Running,
  NodeStatus.Verifying,
  NodeStatus.WaitingInput,
  NodeStatus.AwaitingAcceptance,
]);

export function createCollaborationSources(
  { db, knowledge, decks: presentations, slots, log }: Deps,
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
  // 只查一次来源，按对象批量读取当前计划、最新研究和制稿轮次。正文、引用、指令和页面内容留在详情。
  function list(id?: string) {
    assistant.refreshSources(id);
    const byKind: Record<Kind, Map<string, Source>> = {
      task: new Map(),
      knowledge_conversation: new Map(),
      deck: new Map(),
    };
    const { indexed, linked, transferred } = repo.byConversation(id);
    for (const row of indexed) byKind[row.kind].set(row.id, { conversationId: row.conversationId, seq: row.seq });
    const taskSources = byKind.task;
    for (const row of linked)
      if (!taskSources.has(row.id)) taskSources.set(row.id, { conversationId: row.conversationId, seq: null });
    for (const row of transferred) taskSources.set(row.id, { conversationId: row.conversationId, seq: row.seq });
    const items: CollaborationDTO[] = id ? assistant.specialistWork(id) : [];
    const taskIds = [...taskSources.keys()];
    const topicRows = repo.topics([...byKind.knowledge_conversation.keys()]);
    const { rows: deckRows, counts } = repo.decks([...byKind.deck.keys()]);
    const parts = repo.requests(
      taskIds,
      [...topicRows, ...deckRows].map((row) => row.attemptId).filter((id) => id !== null),
    );
    const taskInbox = Map.groupBy(parts, (p) => p.taskId);
    const attemptInbox = Map.groupBy(parts, (p) => p.attemptId);
    const requestsFor = (id: string | null) => (id === null ? [] : (attemptInbox.get(id) ?? []).map((p) => p.id));
    if (taskIds.length) {
      const { rows, steps } = repo.taskProgress(taskIds);
      const plans = Map.groupBy(steps, (n) => n.id);
      for (const { failure, ...row } of rows) {
        const plan = plans.get(row.id) ?? [];
        const open = taskInbox.get(row.id) ?? [];
        const questions = open
          .filter((p) => p.kind === InboxKind.Question)
          .map((p) => {
            const payload = questionPayloadSchema.parse(JSON.parse(p.payload));
            return { id: p.id, title: 'question' in payload ? payload.question : p.title };
          });
        items.push({
          ...row,
          ...positionOf(taskSources, row.id),
          kind: EntityKind.Task,
          problem: problem(failure),
          stage: plan.find((n) => working.has(n.status))?.title ?? null,
          questions,
          inboxIds: open.map((p) => p.id),
          done: plan.filter((n) => n.status === NodeStatus.Done).length,
          total: plan.length,
          updatedAt: Math.max(row.updatedAt, ...plan.map((n) => n.updatedAt)),
        });
      }
    }
    for (const row of topicRows) {
      const { id, title, projectId, status, error, attemptId, updatedAt, endedAt } = row;
      items.push({
        ...positionOf(byKind.knowledge_conversation, id),
        kind: EntityKind.KnowledgeConversation,
        attemptId,
        id,
        title,
        projectId,
        updatedAt: Math.max(updatedAt, endedAt ?? 0),
        status: status === null ? KnowledgeTurnStatus.Failed : knowledgeTurnStatusOf(status),
        problem: attemptId === null ? ErrorCode.KnowledgeNotStarted : problem(error),
        inboxIds: requestsFor(attemptId),
      });
    }
    const pages = new Map(counts.map((c) => [c.id, c]));
    for (const row of deckRows) {
      const { id, title, error, attemptId, updatedAt, endedAt } = row;
      const { slideCount, madeCount } = pages.get(id) ?? { slideCount: 0, madeCount: 0 };
      const status = deckStatusOf({
        outlineConfirmed: row.confirmed !== null,
        slideCount,
        madeCount,
        latestRun:
          row.kind === null || row.status === null ? null : { kind: deckRunKindOf(row.kind), status: row.status },
      });
      items.push({
        ...positionOf(byKind.deck, id),
        kind: EntityKind.Deck,
        attemptId,
        id,
        title,
        updatedAt: Math.max(updatedAt, endedAt ?? 0),
        status,
        slides: slideCount,
        problem: attemptId === null ? ErrorCode.DeckNotStarted : problem(error),
        inboxIds: requestsFor(attemptId),
      });
    }
    const jobsList = repo.jobs(id);
    for (const { childUpdated, createdAt, finishedAt, ...job } of jobsList)
      items.push({
        ...job,
        kind: 'delegation',
        // 委派的历史记录只有诊断文本，摘要只按结束状态展示原因。
        problem: null,
        removed: childUpdated === null,
        status: job.status ?? AssistantTurnStatus.Running,
        queuePosition: slots.position(job.childId),
        updatedAt: finishedAt ?? childUpdated ?? createdAt,
        inboxIds: [],
      });
    return items;
  }
  const operations = [
    implement(listCollaborationsOp, ({ id, query }) => {
      const term = query?.toLowerCase();
      const items = list(id).filter(
        (item) =>
          !term ||
          item.title.toLowerCase().includes(term) ||
          (item.kind === EntityKind.Task && item.key.toLowerCase().includes(term)),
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
