import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { assistantConversationsTable } from '../assistant/assistant.table.ts';
import { tasksTable } from '../tasks/tasks.table.ts';

export const contextCompactions = sqliteTable(
  'context_compactions',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id').notNull(),
    conversationId: text('conversation_id').references(() => assistantConversationsTable.id, { onDelete: 'cascade' }),
    taskId: text('task_id').references(() => tasksTable.id, { onDelete: 'cascade' }),
    boundaryMessageId: text('boundary_message_id').notNull(),
    summaryText: text('summary_text').notNull(),
    model: text('model').notNull(),
    trigger: text('trigger', { enum: ['auto', 'manual'] }).notNull(),
    tokensBefore: integer('tokens_before'),
    tokensAfter: integer('tokens_after'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('context_compactions_session_idx').on(t.sessionId)],
);
