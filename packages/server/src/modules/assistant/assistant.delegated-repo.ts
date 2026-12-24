import { AttemptKind, InboxKind } from '@aw/shared';
import { and, eq, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm';
import type { DbExecutor } from '../../core/db/database.ts';
import { attemptsTable as attempts } from '../attempts/index.ts';
import { gitReviewsTable as reviews } from '../git-reviews/index.ts';
import { inboxItemsTable as inbox } from '../inbox/index.ts';
import { nodesTable as nodes } from '../nodes/index.ts';
import { schedulesTable as schedules } from '../schedules/index.ts';
import { tasksTable as tasks } from '../tasks/index.ts';
import { assistantDelegationsTable as jobs } from './assistant.collaboration.table.ts';
import { assistantWorkspacesTable as workspaces } from './assistant.development.table.ts';
import type { Conversation } from './assistant.repo.ts';

/** 旧委派没有 targetProjectId。父会话删除或委派完成后仍按子会话和原登记目录核对。 */
export function delegatedWorkspace(db: DbExecutor, c: Conversation) {
  if (!c.projectId || !c.workspaceId) return;
  return db
    .select({ projectId: workspaces.projectId, directory: workspaces.directory })
    .from(jobs)
    .innerJoin(workspaces, eq(jobs.directory, workspaces.directory))
    .where(
      and(
        eq(jobs.childId, c.id),
        eq(workspaces.id, c.workspaceId),
        eq(workspaces.projectId, c.projectId),
        isNull(workspaces.releasedAt),
        or(isNull(jobs.targetProjectId), eq(jobs.targetProjectId, c.projectId)),
      ),
    )
    .get();
}

/** 查询只返回归属。计划、节点、测试与差异仍由领域服务校验任务内的版本和实例。 */
export function delegatedObjects(
  db: DbExecutor,
  { projectId, directory }: { projectId: string; directory: string },
  reviewInScope: (reviewId: string) => boolean,
) {
  const task = and(eq(tasks.projectId, projectId), or(isNull(tasks.oldProjectId), eq(tasks.oldProjectId, projectId)));
  const taskIds = db.select({ id: tasks.id }).from(tasks).where(task);
  const attempt = and(
    eq(attempts.projectId, projectId),
    or(isNull(attempts.taskId), inArray(attempts.taskId, taskIds)),
    or(ne(attempts.kind, AttemptKind.CommitMessage), eq(attempts.directory, directory)),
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
      .where(and(attempt, or(ne(attempts.kind, AttemptKind.GitReview), inArray(attempts.id, reports))));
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
    task(id: string) {
      return db
        .select({ baseBranch: tasks.baseBranch })
        .from(tasks)
        .where(and(eq(tasks.id, id), task))
        .get();
    },
    attempt(id: string) {
      const row = db
        .select({ kind: attempts.kind, reviewId: reviews.id })
        .from(attempts)
        .leftJoin(reviews, eq(attempts.id, reviews.attemptId))
        .where(and(eq(attempts.id, id), attempt))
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
