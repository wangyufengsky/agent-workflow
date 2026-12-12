import { and, desc, eq, isNotNull } from 'drizzle-orm';
import type { DbExecutor } from '../../core/db/database.ts';
import { tasksTable as tasks } from '../tasks/index.ts';
import { assistantConversationsTable as chats } from './assistant.table.ts';
import { assistantTransfersTable as links } from './assistant.transfers.table.ts';

export function createTransferRepo(db: DbExecutor) {
  return {
    find(id: string, requestId: string) {
      return db
        .select({ taskId: links.taskId })
        .from(links)
        .where(and(eq(links.conversationId, id), eq(links.requestId, requestId)))
        .get()?.taskId;
    },
    title(taskId: string) {
      const row = db.select({ title: tasks.title }).from(tasks).where(eq(tasks.id, taskId)).get();
      if (!row) throw new Error('Missing transferred task');
      return row.title;
    },
    add(row: typeof links.$inferInsert) {
      db.insert(links).values(row).run();
    },
    origin(taskId: string) {
      return db
        .select({ id: chats.id })
        .from(links)
        .innerJoin(chats, eq(links.conversationId, chats.id))
        .where(eq(links.taskId, taskId))
        .get()?.id;
    },
    list() {
      return db
        .select({
          taskId: links.taskId,
          conversationId: links.conversationId,
          seq: links.seq,
          title: tasks.title,
          status: tasks.status,
          available: isNotNull(chats.id).mapWith(Boolean),
        })
        .from(links)
        .innerJoin(tasks, eq(tasks.id, links.taskId))
        .leftJoin(chats, eq(chats.id, links.conversationId))
        .orderBy(desc(tasks.createdAt))
        .all();
    },
  };
}
