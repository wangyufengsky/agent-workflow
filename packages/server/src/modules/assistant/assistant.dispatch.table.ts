import type { DispatchKind, DispatchStatus } from '@aw/shared';
import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { assistantConversationsTable as chats } from './assistant.table.ts';

// 仅保存业务引用。正文由所属模块在真正获得额度时按当前授权重建。
export const assistantDispatches = sqliteTable(
  'assistant_dispatches',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    conversationId: text('conversation_id')
      .notNull()
      .references(() => chats.id, { onDelete: 'cascade' }),
    eventKey: text('event_key').notNull(),
    // 业务事件键保持不变，待投递的内容可以随补充说明更新。
    contentMessageId: text('content_message_id'),
    kind: text('kind').$type<DispatchKind>().notNull(),
    subjectId: text('subject_id').notNull(),
    rootId: text('root_id'),
    generation: integer('generation').notNull(),
    status: text('status').$type<DispatchStatus>().notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    sessionId: text('session_id'),
    messageId: text('message_id'),
    turnId: integer('turn_id'),
    problem: text('problem'),
  },
  (t) => [
    uniqueIndex('assistant_dispatch_event_idx').on(t.conversationId, t.eventKey),
    index('assistant_dispatch_queue_idx').on(t.status, t.conversationId, t.id),
    index('assistant_dispatch_turn_idx').on(t.turnId),
    index('assistant_dispatch_root_idx').on(t.rootId, t.turnId),
  ],
);

export const assistantKnowledgeRecipients = sqliteTable('assistant_knowledge_recipients', {
  turnId: text('turn_id').primaryKey(),
  knowledgeId: text('knowledge_id').notNull(),
  conversationId: text('conversation_id')
    .notNull()
    .references(() => chats.id, { onDelete: 'cascade' }),
});

// 故意不级联删除。对话被删或运行时断开后仍须清理临时配置和专用物理会话。
export const assistantRestrictedSessions = sqliteTable('assistant_restricted_sessions', {
  messageId: text('message_id').primaryKey(),
  ownerId: text('owner_id').notNull(),
  turnId: integer('turn_id').notNull(),
  sessionId: text('session_id'),
});
