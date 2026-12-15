import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { assistantConversationsTable } from '../assistant/assistant.table.ts';
import { attemptsTable } from '../attempts/attempts.table.ts';

// JSON 由读取端逐行解码。损坏的快照只能触发重建，不得在 ORM 中中断整批。
export const windows = sqliteTable('context_windows', {
  sessionId: text('session_id').primaryKey(),
  conversationId: text('conversation_id').references(() => assistantConversationsTable.id, { onDelete: 'cascade' }),
  attemptId: text('attempt_id').references(() => attemptsTable.id, { onDelete: 'cascade' }),
  epoch: text('epoch').notNull(),
  generation: integer('generation').notNull(),
  checkpoint: text('checkpoint'),
  checksum: text('checksum'),
  progress: text('progress'),
  manual: integer('manual', { mode: 'boolean' }).notNull().default(false),
  recovery: text('recovery'),
  updatedAt: integer('updated_at').notNull(),
});
export const windowIndex = sqliteTable(
  'context_window_index',
  {
    sessionId: text('session_id')
      .notNull()
      .references(() => windows.sessionId, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    messageId: text('message_id').notNull(),
    entry: text('entry').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.sessionId, t.seq] }),
    uniqueIndex('context_window_message').on(t.sessionId, t.messageId),
  ],
);
export const windowSends = sqliteTable(
  'context_sends',
  {
    requestId: text('request_id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => windows.sessionId, { onDelete: 'cascade' }),
    stepKey: text('step_key').notNull(),
    generation: integer('generation').notNull(),
    snapshot: text('snapshot').notNull(),
    createdAt: integer('created_at').notNull(),
    receivedAt: integer('received_at'),
    httpStatus: integer('http_status'),
  },
  (t) => [
    uniqueIndex('context_send_step').on(t.sessionId, t.stepKey),
    index('context_send_time').on(t.sessionId, t.createdAt),
  ],
);

// 仅保存尚未发布的索引坐标。按物理会话重用，随持有者删除或提交新一代清除。
export const windowPages = sqliteTable(
  'context_window_pages',
  {
    sessionId: text('session_id').notNull(),
    conversationId: text('conversation_id').references(() => assistantConversationsTable.id, { onDelete: 'cascade' }),
    attemptId: text('attempt_id').references(() => attemptsTable.id, { onDelete: 'cascade' }),
    epoch: text('epoch').notNull(),
    parent: integer('parent').notNull(),
    root: text('root').notNull(),
    page: integer('page').notNull(),
    chain: text('chain').notNull(),
    entries: text('entries').notNull(),
  },
  (t) => [primaryKey({ columns: [t.sessionId, t.page] })],
);
