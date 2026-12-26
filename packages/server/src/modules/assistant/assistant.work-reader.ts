import {
  AppError,
  AssistantTurnStatus,
  type CollaborationDTO,
  deckRunKindOf,
  deckStatusOf,
  EntityKind,
  ErrorCode,
  errorInfoSchema,
  InboxKind,
  KnowledgeTurnStatus,
  knowledgeLink,
  knowledgeTurnSchema,
  knowledgeTurnStatusOf,
  NodeStatus,
  questionPayloadSchema,
  slideContentSchema,
  type WorkReference,
} from '@aw/shared';
import type { DbExecutor } from '../../core/db/database.ts';
import type { ModelSlots } from '../model-slots/index.ts';
import { collaborationRepo, type Kind } from './assistant.collaboration-sources.repo.ts';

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

type RelatedWork = Exclude<CollaborationDTO, { kind: 'specialist' }>;
export function createWorkReader(
  { db, slots }: { db: DbExecutor; slots: ModelSlots },
  refresh: (ids?: string[]) => void,
) {
  const repo = collaborationRepo(db);
  // 只查一次来源，按对象批量读取当前计划、最新研究和制稿轮次。正文、引用、指令和页面内容留在详情。
  function list(ids?: string[], includeForms = false) {
    refresh(ids);
    const byKind: Record<Kind, Map<string, Source>> = {
      task: new Map(),
      knowledge_conversation: new Map(),
      deck: new Map(),
    };
    const { indexed, linked, transferred } = repo.byConversation(ids);
    for (const row of indexed) byKind[row.kind].set(row.id, { conversationId: row.conversationId, seq: row.seq });
    const taskSources = byKind.task;
    for (const row of linked)
      if (!taskSources.has(row.id)) taskSources.set(row.id, { conversationId: row.conversationId, seq: null });
    for (const row of transferred) taskSources.set(row.id, { conversationId: row.conversationId, seq: row.seq });
    const items: RelatedWork[] = [];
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
            return {
              id: p.id,
              nodeId: p.nodeId,
              ...(includeForms && { payload }),
              title: 'question' in payload ? payload.question : p.title,
            };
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
        projectId: row.projectId,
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
    const jobsList = repo.jobs(ids);
    for (const { childUpdated, createdAt, finishedAt, archived, ...job } of jobsList) {
      if (archived) continue;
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
    }
    return items;
  }
  return { list, visibleFamily: repo.visibleFamily, positions: repo.positions, projectOf: repo.projectOf };
}

type Reader = ReturnType<typeof createWorkReader>;

const missing = {
  deck: ErrorCode.DeckNotFound,
  task: ErrorCode.TaskNotFound,
  knowledge_conversation: ErrorCode.KnowledgeConversationNotFound,
  delegation: ErrorCode.AssistantDelegationMissing,
};

export const sessionHref = (id: string) => `/?conversation=${id}&original=true`;

// 结果回传给出可直接引用的完整链接，模型不需要重新拼接主页路径和查询参数。
export const sessionCitation = (id: string) => `[原会话](${sessionHref(id)})`;

export function summary(item: RelatedWork) {
  const { kind, id, conversationId, title, status, inboxIds } = item;
  const base = { kind, id, title, status, conversationId, pending: inboxIds.length, problem: item.problem };
  switch (item.kind) {
    case 'task': {
      const href = `/tasks/${id}`;
      const questions = item.questions.map((q) => ({
        ...q,
        href: q.nodeId ? `${href}/nodes/${q.nodeId}?question=${q.id}` : href,
      }));
      return {
        ...base,
        projectId: item.projectId,
        key: item.key,
        stage: item.stage,
        done: item.done,
        total: item.total,
        questions,
        href,
      };
    }
    case 'deck':
      return { ...base, projectId: item.projectId, slides: item.slides, href: `/ppt/${id}` };
    case 'knowledge_conversation':
      return { ...base, projectId: item.projectId, href: knowledgeLink(id) };
    case 'delegation':
      return {
        ...base,
        childId: item.childId,
        removed: item.removed,
        targetProjectName: item.targetProjectName,
        queuePosition: item.queuePosition,
        href: sessionHref(item.removed ? conversationId : item.childId),
      };
  }
}

// 原文只进入本次模型请求。历史记录保留用户选择的位置，不能把刷新后的标题或其他会话的摘录当作授权。
export function resolveWorkReferences(work: Reader, id: string, refs: WorkReference[]) {
  const items = new Map(work.list(work.visibleFamily(id)).map((item) => [`${item.kind}:${item.id}`, item]));
  const selected = refs.map((ref) => {
    const item = items.get(`${ref.kind}:${ref.id}`);
    if (!item) throw new AppError(missing[ref.kind], 'Work is unavailable in this conversation');
    return { ref, object: summary(item) };
  });
  const { pages, answers, steps, delegated } = work.positions(refs);
  return selected.map(({ ref, object }) => {
    switch (ref.kind) {
      case 'deck': {
        if (!ref.slideId) return object;
        const slide = pages.find((s) => s.deckId === ref.id && s.id === ref.slideId);
        if (!slide) throw new AppError(ErrorCode.DeckSlideNotFound, 'Slide does not belong to this deck');
        return {
          ...object,
          href: `${object.href}?slide=${slide.id}`,
          slide: { ...slide, content: slide.content && slideContentSchema.parse(JSON.parse(slide.content)) },
        };
      }
      case 'knowledge_conversation': {
        if (!ref.turnId) return object;
        const turn = answers.find((t) => t.conversationId === ref.id && t.id === ref.turnId);
        if (!turn)
          throw new AppError(ErrorCode.KnowledgeConversationNotFound, 'Turn does not belong to this conversation');
        const { citations, ...answer } = turn;
        if (!ref.cite) return { ...object, href: `${object.href}?turn=${turn.id}`, turn: answer };
        const citation = citations && knowledgeTurnSchema.shape.citations.parse(JSON.parse(citations))[ref.cite - 1];
        if (!citation) throw new AppError(ErrorCode.KnowledgeCitationNotFound, 'Citation does not belong to this turn');
        return {
          ...object,
          href: knowledgeLink(ref.id, { turnId: turn.id, index: ref.cite }),
          turn: answer,
          cite: ref.cite,
          citation,
        };
      }
      case 'task': {
        if (!ref.nodeId) return object;
        const node = steps.find((n) => n.taskId === ref.id && n.id === ref.nodeId);
        if (!node) throw new AppError(ErrorCode.NodeNotFound, 'Node does not belong to this task');
        return { ...object, href: `${object.href}/nodes/${node.id}`, node };
      }
    }
    return { ...object, result: delegated.find((job) => job.id === ref.id)?.result };
  });
}
