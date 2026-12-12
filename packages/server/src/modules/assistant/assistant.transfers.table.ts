import { integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { tasksTable } from '../tasks/tasks.table.ts';

// 来源删除后任务的确认内容、来源位置和提交凭据仍然有效。
export const assistantTransfersTable = sqliteTable(
  'assistant_task_transfers',
  {
    taskId: text('task_id')
      .primaryKey()
      .references(() => tasksTable.id, { onDelete: 'cascade' }),
    conversationId: text('conversation_id').notNull(),
    seq: integer('seq').notNull(),
    requestId: text('request_id').notNull(),
  },
  (t) => [uniqueIndex('assistant_task_transfers_request').on(t.conversationId, t.requestId)],
);
