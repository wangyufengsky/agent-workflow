import type { AssistantTurnStatus, DevelopmentRole, PermissionMode } from '@aw/shared';
import { index, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { assistantConversationsTable } from './assistant.table.ts';

// 父子任一方仍在就保留关系。删除父对话后，子对话仍有来源标记与委派范围。
export const assistantDelegationsTable = sqliteTable(
  'assistant_delegations',
  {
    id: text('id').primaryKey(),
    intentHash: text('intent_hash'),
    generation: integer('generation').notNull().default(0),
    sourceSeq: integer('source_seq'),
    parentId: text('parent_id').notNull(),
    childId: text('child_id').notNull().unique(),
    goal: text('goal').notNull(),
    expected: text('expected').notNull(),
    directory: text('directory').notNull(),
    role: text('role').$type<DevelopmentRole>().notNull(),
    agent: text('agent').notNull(),
    mode: text('mode').$type<PermissionMode>().notNull(),
    createdAt: integer('created_at').notNull(),
    // 排队和待授权直接读助手轮次。结果与发给父对话的待投递消息同事务落库。
    finishedAt: integer('finished_at'),
    outcome: text('outcome').$type<AssistantTurnStatus>(),
    result: text('result'),
    problem: text('problem'),
  },
  (t) => [index('assistant_delegations_parent_idx').on(t.parentId, t.createdAt)],
);

export const assistantMcpGrantsTable = sqliteTable(
  'assistant_mcp_grants',
  {
    conversationId: text('conversation_id')
      .notNull()
      .references(() => assistantConversationsTable.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    tools: text('tools', { mode: 'json' }).$type<string[]>().notNull(),
  },
  (t) => [primaryKey({ columns: [t.conversationId, t.name] })],
);

// 正文索引没有对象标识，且随讨论删除。只保留创建时的定位信息，状态由业务表提供。
export const assistantCollaborationSourcesTable = sqliteTable(
  'assistant_collaboration_sources',
  {
    kind: text('kind').$type<'task' | 'knowledge_conversation' | 'deck'>().notNull(),
    id: text('id').notNull(),
    conversationId: text('conversation_id').notNull(),
    seq: integer('seq').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.kind, t.id] }),
    index('assistant_collaboration_sources_conversation_idx').on(t.conversationId),
  ],
);
