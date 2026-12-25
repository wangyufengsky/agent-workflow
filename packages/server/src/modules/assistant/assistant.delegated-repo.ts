import { AttemptKind, DevelopmentWorkspaceKind, EntityKind, InboxKind } from '@aw/shared';
import { and, eq, inArray, isNotNull, isNull, ne, notInArray, or, sql } from 'drizzle-orm';
import type { DbExecutor } from '../../core/db/database.ts';
import { attemptsTable as attempts } from '../attempts/index.ts';
import { projectDbConnectionsTable as links } from '../databases/index.ts';
import { decksTable as decks, deckRunsTable as runs } from '../decks/index.ts';
import { gitReviewsTable as reviews } from '../git-reviews/index.ts';
import { inboxItemsTable as inbox } from '../inbox/index.ts';
import { knowledgeConversationsTable as threads, knowledgeTurnsTable as turns } from '../knowledge/index.ts';
import { nodesTable as nodes } from '../nodes/index.ts';
import { schedulesTable as schedules } from '../schedules/index.ts';
import { tasksTable as tasks } from '../tasks/index.ts';
import {
  assistantDelegationsTable as jobs,
  assistantCollaborationSourcesTable as origins,
} from './assistant.collaboration.table.ts';
import { assistantWorkspacesTable as workspaces } from './assistant.development.table.ts';
import type { Conversation } from './assistant.repo.ts';
import { assistantConversationsTable as parents } from './assistant.table.ts';

/** 父会话删除时会清空委派卡。仅此时按子会话自身绑定的工作区核对，不恢复卡片内容。 */
export function delegatedWorkspace(db: DbExecutor, c: Conversation) {
  if (!c.projectId || !c.workspaceId) return;
  return db
    .select({
      projectId: workspaces.projectId,
      directory: workspaces.directory,
      id: workspaces.id,
      kind: workspaces.kind,
      conversationId: jobs.childId,
    })
    .from(jobs)
    .innerJoin(workspaces, eq(workspaces.id, c.workspaceId))
    .leftJoin(parents, eq(parents.id, jobs.parentId))
    .where(
      and(
        eq(jobs.childId, c.id),
        eq(workspaces.projectId, c.projectId),
        isNull(workspaces.releasedAt),
        or(
          eq(jobs.directory, workspaces.directory),
          and(isNull(parents.id), eq(jobs.directory, ''), isNull(jobs.checkout), isNull(jobs.targetProjectId)),
        ),
        or(isNull(jobs.targetProjectId), eq(jobs.targetProjectId, c.projectId)),
      ),
    )
    .get();
}

type Workspace = NonNullable<ReturnType<typeof delegatedWorkspace>>;
const codeReaders = [
  AttemptKind.Research,
  AttemptKind.DeckOutline,
  AttemptKind.DeckSlides,
  AttemptKind.DesignGenerate,
  AttemptKind.DesignOutline,
  AttemptKind.DesignRevise,
  AttemptKind.DesignReview,
];

export function standaloneDecks(db: DbExecutor, conversationId: string) {
  return db
    .select({ id: decks.id })
    .from(origins)
    .innerJoin(decks, eq(decks.id, origins.id))
    .where(and(eq(origins.kind, EntityKind.Deck), eq(origins.conversationId, conversationId), isNull(decks.projectId)));
}

/** 查询只返回归属。计划、节点、测试与差异仍由领域服务校验任务内的版本和实例。 */
export function delegatedObjects(db: DbExecutor, workspace: Workspace, reviewInScope: (reviewId: string) => boolean) {
  const { projectId, directory } = workspace;
  const ownDecks = standaloneDecks(db, workspace.conversationId);
  const ownRuns = db.select({ id: runs.attemptId }).from(runs).where(inArray(runs.deckId, ownDecks));
  const task = and(eq(tasks.projectId, projectId), or(isNull(tasks.oldProjectId), eq(tasks.oldProjectId, projectId)));
  const taskIds = db.select({ id: tasks.id }).from(tasks).where(task);
  const attempt = (active: boolean) =>
    or(
      and(isNull(attempts.projectId), inArray(attempts.id, ownRuns)),
      and(
        eq(attempts.projectId, projectId),
        or(isNull(attempts.taskId), inArray(attempts.taskId, taskIds)),
        or(ne(attempts.kind, AttemptKind.CommitMessage), eq(attempts.directory, directory)),
        active ? or(notInArray(attempts.kind, codeReaders), eq(attempts.directory, directory)) : undefined,
      ),
    );

  function inboxSelection() {
    // 只有报告来源另受工作树限制。仅反查有待办的报告，沿用报告本身的版本与工作树判定。
    const reports = db
      .select({ id: reviews.id, attemptId: reviews.attemptId })
      .from(inbox)
      .innerJoin(reviews, eq(reviews.attemptId, inbox.attemptId))
      .where(eq(reviews.projectId, projectId))
      .groupBy(reviews.id, reviews.attemptId)
      .all()
      .filter((item) => reviewInScope(item.id))
      .map((item) => item.attemptId);
    const attemptIds = db
      .select({ id: attempts.id })
      .from(attempts)
      .where(and(attempt(true), or(ne(attempts.kind, AttemptKind.GitReview), inArray(attempts.id, reports))));
    const nodeIds = db.select({ id: nodes.id }).from(nodes).where(inArray(nodes.taskId, taskIds));
    const scheduleIds = db.select({ id: schedules.id }).from(schedules).where(eq(schedules.projectId, projectId));
    const schedule = and(
      eq(inbox.kind, InboxKind.ScheduleFailure),
      inArray(sql<string>`json_extract(${inbox.payload}, '$.scheduleId')`, scheduleIds),
    );
    // 每个存在的关联都必须属于此项目。没有任何归属的全局记录不可见。
    const visible = and(
      or(isNotNull(inbox.taskId), isNotNull(inbox.nodeId), isNotNull(inbox.attemptId), schedule),
      or(isNull(inbox.taskId), inArray(inbox.taskId, taskIds)),
      or(isNull(inbox.nodeId), inArray(inbox.nodeId, nodeIds)),
      or(isNull(inbox.attemptId), inArray(inbox.attemptId, attemptIds)),
    );
    if (!visible) throw new Error('Missing inbox ownership filter');
    return visible;
  }
  return {
    sameCheckout(source: { id: string; workspaceId?: string | undefined }) {
      if (source.workspaceId === workspace.id) return true;
      if (workspace.kind !== DevelopmentWorkspaceKind.Direct) return false;
      if (source.workspaceId === undefined) return true;
      return !!db
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(
          and(
            eq(workspaces.id, source.workspaceId),
            eq(workspaces.kind, DevelopmentWorkspaceKind.Direct),
            eq(workspaces.projectId, projectId),
            eq(workspaces.directory, directory),
          ),
        )
        .get();
    },
    sharedConnection(id: string) {
      return !!db
        .select({ id: links.dbConnectionId })
        .from(links)
        .where(and(eq(links.dbConnectionId, id), ne(links.projectId, projectId)))
        .get();
    },
    citationThread(turnId: string) {
      return db
        .select({ id: threads.id })
        .from(turns)
        .innerJoin(threads, eq(turns.conversationId, threads.id))
        .where(and(eq(turns.id, turnId), eq(threads.projectId, projectId)))
        .get()?.id;
    },
    unboundDecks: () => ownDecks.all().map((deck) => deck.id),
    task(id: string) {
      return db
        .select({ baseBranch: tasks.baseBranch })
        .from(tasks)
        .where(and(eq(tasks.id, id), task))
        .get();
    },
    attempt(id: string, active = true) {
      const row = db
        .select({ kind: attempts.kind, reviewId: reviews.id })
        .from(attempts)
        .leftJoin(reviews, eq(attempts.id, reviews.attemptId))
        .where(and(eq(attempts.id, id), attempt(active)))
        .get();
      return !!row && (row.kind !== AttemptKind.GitReview || (row.reviewId !== null && reviewInScope(row.reviewId)));
    },
    inboxSelection,
    item(id: string) {
      return !!db
        .select({ id: inbox.id })
        .from(inbox)
        .where(and(eq(inbox.id, id), inboxSelection()))
        .get();
    },
  };
}
