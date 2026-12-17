import { EntityKind, InboxStatus } from '@aw/shared';
import { and, count, eq, inArray, isNotNull, max, or, sql } from 'drizzle-orm';
import type { DbExecutor } from '../../core/db/database.ts';
import { attemptsTable as attempts } from '../attempts/index.ts';
import { decksTable as decks, deckRunsTable as runs, deckSlidesTable as slides } from '../decks/index.ts';
import { inboxItemsTable as inbox } from '../inbox/index.ts';
import { knowledgeConversationsTable as topics, knowledgeTurnsTable as turns } from '../knowledge/index.ts';
import { nodesTable as nodes } from '../nodes/index.ts';
import { projectsTable as projects } from '../projects/index.ts';
import { tasksTable as tasks } from '../tasks/index.ts';
import {
  assistantDelegationsTable as jobs,
  assistantSessionMessages as messages,
  assistantCollaborationSourcesTable as origins,
} from './assistant.collaboration.table.ts';

import { assistantConversationsTable as chats, assistantTaskFollowupsTable as followups } from './assistant.table.ts';
import { assistantTransfersTable as transfers } from './assistant.transfers.table.ts';
export type Kind = (typeof origins.$inferSelect)['kind'];
export function collaborationRepo(db: DbExecutor) {
  const attempt = {
    attemptId: attempts.id,
    status: attempts.status,
    error: attempts.error,
    endedAt: attempts.endedAt,
  };
  return {
    addSource(row: typeof origins.$inferInsert) {
      db.insert(origins).values(row).run();
    },
    source(kind: Kind, id: string) {
      const position = {
        conversationId: origins.conversationId,
        seq: origins.seq,
        available: isNotNull(chats.id).mapWith(Boolean),
      };
      if (kind === EntityKind.Task) {
        const transfer = db
          .select({ ...position, conversationId: transfers.conversationId, seq: transfers.seq })
          .from(transfers)
          .leftJoin(chats, eq(chats.id, transfers.conversationId))
          .where(eq(transfers.taskId, id))
          .get();
        if (transfer) return transfer;
      }
      return db
        .select(position)
        .from(origins)
        .leftJoin(chats, eq(chats.id, origins.conversationId))
        .where(and(eq(origins.kind, kind), eq(origins.id, id)))
        .get();
    },
    linkedTask(id: string) {
      return db
        .select({ conversationId: followups.conversationId })
        .from(followups)
        .where(eq(followups.taskId, id))
        .get();
    },
    byConversation(id?: string) {
      const indexed = db
        .select({ kind: origins.kind, id: origins.id, seq: origins.seq, conversationId: origins.conversationId })
        .from(origins)
        .innerJoin(chats, eq(chats.id, origins.conversationId))
        .where(id ? eq(origins.conversationId, id) : undefined)
        .all();

      const linked = db
        .select({ id: followups.taskId, conversationId: followups.conversationId })
        .from(followups)
        .where(id ? eq(followups.conversationId, id) : undefined)
        .all();
      const transferred = db
        .select({ id: transfers.taskId, seq: transfers.seq, conversationId: transfers.conversationId })
        .from(transfers)
        .innerJoin(chats, eq(transfers.conversationId, chats.id))
        .where(id ? eq(transfers.conversationId, id) : undefined)
        .all();

      return { indexed, linked, transferred };
    },
    requests(taskIds: string[], attemptIds: string[]) {
      if (!taskIds.length && !attemptIds.length) return [];
      return db
        .select({
          id: inbox.id,
          kind: inbox.kind,
          taskId: inbox.taskId,
          attemptId: inbox.attemptId,
          title: inbox.title,
          payload: inbox.payload,
        })
        .from(inbox)
        .where(
          and(
            eq(inbox.status, InboxStatus.Open),
            or(inArray(inbox.taskId, taskIds), inArray(inbox.attemptId, attemptIds)),
          ),
        )
        .all();
    },
    taskProgress(taskIds: string[]) {
      const rows = db
        .select({
          id: tasks.id,
          key: tasks.key,
          projectId: tasks.projectId,
          title: tasks.title,
          status: tasks.status,
          updatedAt: tasks.updatedAt,
          failure: tasks.failure,
        })
        .from(tasks)
        .where(inArray(tasks.id, taskIds))
        .all();
      const steps = db
        .select({ id: nodes.taskId, title: nodes.title, status: nodes.status, updatedAt: nodes.updatedAt })
        .from(nodes)
        .innerJoin(tasks, eq(nodes.planId, tasks.currentPlanId))
        .where(inArray(nodes.taskId, taskIds))
        .all();

      return { rows, steps };
    },
    // 旧库可能已保存问答或文稿、来源和材料，却没有首轮执行。保留对象供用户打开和继续。
    topics(topicIds: string[]) {
      if (!topicIds.length) return [];
      const latest = db
        .select({ id: turns.conversationId, seq: max(turns.seq).as('last_seq') })
        .from(turns)
        .where(inArray(turns.conversationId, topicIds))
        .groupBy(turns.conversationId)
        .as('last_turn');
      return db
        .select({
          ...attempt,
          id: topics.id,
          title: topics.title,
          updatedAt: topics.updatedAt,
          projectId: topics.projectId,
        })
        .from(topics)
        .leftJoin(latest, eq(latest.id, topics.id))
        .leftJoin(turns, and(eq(turns.conversationId, topics.id), eq(turns.seq, latest.seq)))
        .leftJoin(attempts, eq(attempts.id, turns.attemptId))
        .where(inArray(topics.id, topicIds))
        .all();
    },
    decks(deckIds: string[]) {
      if (!deckIds.length) return { rows: [], counts: [] };
      const latest = db
        .select({ id: runs.deckId, seq: max(runs.seq).as('last_seq') })
        .from(runs)
        .where(inArray(runs.deckId, deckIds))
        .groupBy(runs.deckId)
        .as('last_run');
      const rows = db
        .select({
          ...attempt,
          id: decks.id,
          title: decks.title,
          updatedAt: decks.updatedAt,
          confirmed: decks.outlineConfirmedAt,
          kind: attempts.kind,
        })
        .from(decks)
        .leftJoin(latest, eq(latest.id, decks.id))
        .leftJoin(runs, and(eq(runs.deckId, decks.id), eq(runs.seq, latest.seq)))
        .leftJoin(attempts, eq(attempts.id, runs.attemptId))
        .where(inArray(decks.id, deckIds))
        .all();
      const counts = db
        .select({ id: slides.deckId, slideCount: count(), madeCount: count(slides.content) })
        .from(slides)
        .where(inArray(slides.deckId, deckIds))
        .groupBy(slides.deckId)
        .all();

      return { rows, counts };
    },
    messages(id: string) {
      const outgoing = eq(messages.fromConversationId, id);
      const peer = sql`case when ${outgoing} then ${messages.toConversationId} else ${messages.fromConversationId} end`;
      return db
        .select({
          id: messages.id,
          peerId: chats.id,
          peerTitle: chats.title,
          projectName: projects.name,
          outgoing: outgoing.mapWith(Boolean),
          content: messages.content,
          expectReply: messages.expectReply,
          createdAt: messages.createdAt,
        })
        .from(messages)
        .innerJoin(chats, eq(chats.id, peer))
        .leftJoin(projects, eq(chats.projectId, projects.id))
        .where(or(outgoing, eq(messages.toConversationId, id)))
        .orderBy(messages.createdAt, sql`${messages}.rowid`)
        .all();
    },
    // 父会话已删除时仅为子会话保留来源，不再作为工作命中搜索。
    jobs(id?: string) {
      return db
        .select({
          id: jobs.id,
          childId: jobs.childId,
          targetProjectName: projects.name,
          conversationId: jobs.parentId,
          seq: jobs.sourceSeq,
          title: jobs.goal,
          createdAt: jobs.createdAt,
          finishedAt: jobs.finishedAt,
          status: jobs.outcome,
          childUpdated: chats.updatedAt,
        })
        .from(jobs)
        .leftJoin(chats, eq(jobs.childId, chats.id))
        .leftJoin(projects, eq(jobs.targetProjectId, projects.id))
        .where(
          and(id ? eq(jobs.parentId, id) : undefined, inArray(jobs.parentId, db.select({ id: chats.id }).from(chats))),
        )
        .all();
    },
  };
}
