import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { assistantConversationsTable, assistantTurnsTable } from './assistant.table.ts';

// 来源可被单独删除，子对话仍保有分支时的消息与附件。
export const assistantForksTable = sqliteTable('assistant_forks', {
  conversationId: text('conversation_id')
    .primaryKey()
    .references(() => assistantConversationsTable.id, { onDelete: 'cascade' }),
  parentId: text('parent_id').notNull(),
  cutoffSeq: integer('cutoff_seq').notNull(),
});

// 每个开发轮次只保存实际写入的文件前后版本。原有脏文件只记指纹，不复制整个仓库。
export const assistantChangesTable = sqliteTable('assistant_changes', {
  turnId: integer('turn_id')
    .primaryKey()
    .references(() => assistantTurnsTable.id, { onDelete: 'cascade' }),
  sessionId: text('session_id').notNull(),
  startSeq: integer('start_seq').notNull(),
  baseline: text('baseline').notNull(),
  changes: text('changes').notNull(),
  conflicts: text('conflicts').notNull(),
});

// 文件与 SQLite 不能原子提交。开始前持久化目标，逐文件记下断点，全部成功才变更有效消息范围。
export const assistantRestoresTable = sqliteTable(
  'assistant_restores',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    conversationId: text('conversation_id')
      .notNull()
      .references(() => assistantConversationsTable.id, { onDelete: 'cascade' }),
    firstTurn: integer('first_turn').notNull(),
    lastTurn: integer('last_turn').notNull(),
    endSeq: integer('end_seq').notNull(),
    originalSession: text('original_session'),
    direction: text('direction').$type<'undo' | 'redo'>().notNull(),
    pendingPath: text('pending_path'),
    closedAt: integer('closed_at'),
  },
  (t) => [index('assistant_restores_conversation_idx').on(t.conversationId, t.id)],
);

// 原生分支会重编号。只继承确认来自用户且复制前后正文一致的消息标识，不继承任何授权。
export const copiedInputs = sqliteTable(
  'assistant_copied_inputs',
  {
    conversationId: text('conversation_id')
      .notNull()
      .references(() => assistantConversationsTable.id, { onDelete: 'cascade' }),
    sessionId: text('session_id').notNull(),
    messageId: text('message_id').primaryKey(),
  },
  (t) => [index('assistant_copied_owner').on(t.conversationId, t.sessionId)],
);
