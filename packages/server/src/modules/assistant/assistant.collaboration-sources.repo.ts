import { EntityKind, InboxStatus, InputRef, type WorkReference } from '@aw/shared';
import { and, count, eq, inArray, isNotNull, max, or, sql } from 'drizzle-orm';
import type { DbExecutor } from '../../core/db/database.ts';
import { attemptsTable as attempts } from '../attempts/index.ts';
import { batchesTable as batches } from '../batches/index.ts';
import { decksTable as decks, deckRunsTable as runs, deckSlidesTable as slides } from '../decks/index.ts';
import { projectDesignsTable as designs } from '../designs/index.ts';
import { gitReviewsTable as reviews } from '../git-reviews/index.ts';
import { inboxItemsTable as inbox } from '../inbox/index.ts';
import { initiativesTable as initiatives } from '../initiatives/index.ts';
import { knowledgeConversationsTable as topics, knowledgeTurnsTable as turns } from '../knowledge/index.ts';
import { nodesTable as nodes } from '../nodes/index.ts';
import { projectsTable as projects } from '../projects/index.ts';
import { schedulesTable as schedules } from '../schedules/index.ts';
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
    projectOf(kind: InputRef, id: string) {
      switch (kind) {
        case InputRef.GitReview:
          return db.select({ project: reviews.projectId }).from(reviews).where(eq(reviews.id, id)).get()?.project;
        case InputRef.Design:
          return db.select({ project: designs.projectId }).from(designs).where(eq(designs.id, id)).get()?.project;
        case InputRef.Initiative:
          return db.select({ project: initiatives.projectId }).from(initiatives).where(eq(initiatives.id, id)).get()
            ?.project;
        case InputRef.Batch:
          return db.select({ project: batches.projectId }).from(batches).where(eq(batches.id, id)).get()?.project;
        case InputRef.Schedule:
          return db.select({ project: schedules.projectId }).from(schedules).where(eq(schedules.id, id)).get()?.project;
        case InputRef.Deck:
          return db.select({ project: decks.projectId }).from(decks).where(eq(decks.id, id)).get()?.project;
        case InputRef.Task:
          return db.select({ project: tasks.projectId }).from(tasks).where(eq(tasks.id, id)).get()?.project;
        case InputRef.KnowledgeConversation:
          return db.select({ project: topics.projectId }).from(topics).where(eq(topics.id, id)).get()?.project;
        case InputRef.InboxItem: {
          const request = db
            .select({ task: tasks.projectId, attempt: attempts.projectId })
            .from(inbox)
            .leftJoin(tasks, eq(inbox.taskId, tasks.id))
            .leftJoin(attempts, eq(inbox.attemptId, attempts.id))
            .where(eq(inbox.id, id))
            .get();
          return request?.task ?? request?.attempt;
        }
      }
    },
    // 只读取用户点名且通过归属核对的定位。每种材料一次查询，页、轮和节点同时匹配所属对象。
    positions(refs: WorkReference[]) {
      const pages = refs.flatMap((r) =>
        r.kind === 'deck' && r.slideId ? [and(eq(slides.deckId, r.id), eq(slides.id, r.slideId))] : [],
      );
      const answers = refs.flatMap((r) =>
        r.kind === 'knowledge_conversation' && r.turnId
          ? [and(eq(turns.conversationId, r.id), eq(turns.id, r.turnId))]
          : [],
      );
      const steps = refs.flatMap((r) =>
        r.kind === 'task' && r.nodeId ? [and(eq(nodes.taskId, r.id), eq(nodes.id, r.nodeId))] : [],
      );
      const delegated = refs.filter((r) => r.kind === 'delegation').map((r) => r.id);
      return {
        pages: pages.length
          ? db
              .select({
                id: slides.id,
                deckId: slides.deckId,
                seq: slides.seq,
                title: slides.title,
                content: slides.content,
                notes: slides.notes,
              })
              .from(slides)
              .where(or(...pages))
              .all()
          : [],
        answers: answers.length
          ? db
              .select({
                id: turns.id,
                conversationId: turns.conversationId,
                seq: turns.seq,
                question: turns.question,
                answer: turns.answer,
                citations: turns.citations,
              })
              .from(turns)
              .where(or(...answers))
              .all()
          : [],
        steps: steps.length
          ? db
              .select({ id: nodes.id, taskId: nodes.taskId, title: nodes.title, status: nodes.status })
              .from(nodes)
              .innerJoin(tasks, eq(nodes.planId, tasks.currentPlanId))
              .where(or(...steps))
              .all()
          : [],
        delegated: delegated.length
          ? db.select({ id: jobs.id, result: jobs.result }).from(jobs).where(inArray(jobs.id, delegated)).all()
          : [],
      };
    },
    visibleFamily(root: string) {
      return db
        .select({ id: chats.id })
        .from(chats)
        .where(sql`${chats.id} in (
        WITH RECURSIVE family(id) AS (
          SELECT ${root}
          UNION ALL
          SELECT child_id FROM ${jobs}
            JOIN family ON parent_id = family.id
            JOIN ${chats} ON ${chats.id} = child_id AND ${chats.archived} = 0
        )
        SELECT id FROM family
      )`)
        .all()
        .map((row) => row.id);
    },
    byConversation(ids?: string[]) {
      const indexed = db
        .select({ kind: origins.kind, id: origins.id, seq: origins.seq, conversationId: origins.conversationId })
        .from(origins)
        .innerJoin(chats, eq(chats.id, origins.conversationId))
        .where(ids ? inArray(origins.conversationId, ids) : undefined)
        .all();

      const linked = db
        .select({ id: followups.taskId, conversationId: followups.conversationId })
        .from(followups)
        .where(ids ? inArray(followups.conversationId, ids) : undefined)
        .all();
      const transferred = db
        .select({ id: transfers.taskId, seq: transfers.seq, conversationId: transfers.conversationId })
        .from(transfers)
        .innerJoin(chats, eq(transfers.conversationId, chats.id))
        .where(ids ? inArray(transfers.conversationId, ids) : undefined)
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
          nodeId: inbox.nodeId,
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
    schedules(ids: string[]) {
      const { id, title, projectId, status, nextRunAt, updatedAt } = schedules;
      return ids.length
        ? db
            .select({ id, title, projectId, status, nextRunAt, updatedAt })
            .from(schedules)
            .where(inArray(id, ids))
            .all()
        : [];
    },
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
          projectId: decks.projectId,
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
    jobs(ids?: string[]) {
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
          archived: chats.archived,
        })
        .from(jobs)
        .leftJoin(chats, eq(jobs.childId, chats.id))
        .leftJoin(projects, eq(jobs.targetProjectId, projects.id))
        .where(
          and(
            ids ? inArray(jobs.parentId, ids) : undefined,
            inArray(jobs.parentId, db.select({ id: chats.id }).from(chats)),
          ),
        )
        .all();
    },
  };
}
