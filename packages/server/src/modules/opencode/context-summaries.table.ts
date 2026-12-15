import type { SummaryAudit, SummaryManifest } from '@aw/shared';
import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { assistantConversationsTable } from '../assistant/assistant.table.ts';
import { attemptsTable } from '../attempts/attempts.table.ts';
import { tasksTable } from '../tasks/tasks.table.ts';

export const contextSummaries = sqliteTable('context_summaries', {
  sessionId: text('session_id').primaryKey(),
  taskId: text('task_id').references(() => tasksTable.id, { onDelete: 'cascade' }),
  attemptId: text('attempt_id').references(() => attemptsTable.id, { onDelete: 'cascade' }),
  conversationId: text('conversation_id').references(() => assistantConversationsTable.id, { onDelete: 'cascade' }),
  uptoMessageId: text('upto_message_id').notNull(),
  summaryText: text('summary_text').notNull(),
  manifest: text('manifest', { mode: 'json' }).$type<SummaryManifest>(),
  managerModel: text('manager_model'),
  scopeDigest: text('scope_digest'),
  updatedAt: integer('updated_at').notNull(),
});

// 只保存有界的审计信息，摘要外不再复制历史正文。
export const contextSummaryEvents = sqliteTable(
  'context_summary_events',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    conversationId: text('conversation_id')
      .notNull()
      .references(() => assistantConversationsTable.id, { onDelete: 'cascade' }),
    sessionId: text('session_id').notNull(),
    event: text('event', { mode: 'json' }).notNull().$type<SummaryAudit>(),
  },
  (t) => [index('context_summary_event_idx').on(t.conversationId, t.id)],
);
