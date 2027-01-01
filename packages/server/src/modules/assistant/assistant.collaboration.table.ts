import {
  type AssistantTurnStatus,
  type CollaborationSourceKind,
  type DevelopmentRole,
  delegationCallSchema,
  type HostSelectionKind,
  type PermissionMode,
} from '@aw/shared';
import { customType, index, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { z } from 'zod';
import { assistantConversationsTable } from './assistant.table.ts';

const checkoutSchema = z.strictObject({
  source: delegationCallSchema.shape.delegationSource.unwrap(),
  workspaceId: z.string().min(1),
  isolated: z.boolean(),
  requestFingerprint: z.string().optional(),
  skills: delegationCallSchema.shape.skills,
});
const checkout = customType<{ data: z.output<typeof checkoutSchema>; driverData: string }>({
  dataType: () => 'text',
  fromDriver: (stored) => checkoutSchema.parse(JSON.parse(stored)),
  toDriver: (value) => JSON.stringify(value),
});

// 父级或任一下级仍在就保留关系。删除父对话后，子对话仍有来源标记与委派范围。
export const assistantDelegationsTable = sqliteTable(
  'assistant_delegations',
  {
    id: text('id').primaryKey(),
    sourceSeq: integer('source_seq'),
    targetProjectId: text('target_project_id'),
    // 区分共享父工作区和子会话自有工作树。旧记录没有可靠的物理身份，不从当前主目录补写。
    checkout: checkout('checkout'),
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

export const assistantSessionMessages = sqliteTable(
  'assistant_session_messages',
  {
    id: text('id').primaryKey(),
    fromConversationId: text('from_conversation_id')
      .notNull()
      .references(() => assistantConversationsTable.id, { onDelete: 'cascade' }),
    toConversationId: text('to_conversation_id')
      .notNull()
      .references(() => assistantConversationsTable.id, { onDelete: 'cascade' }),
    content: text('content').notNull(),
    expectReply: integer('expect_reply', { mode: 'boolean' }).notNull().default(false),
    autoHop: integer('auto_hop').notNull().default(0),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    index('assistant_session_messages_from_idx').on(t.fromConversationId),
    index('assistant_session_messages_to_idx').on(t.toConversationId),
  ],
);

// 运行时服务与插件没有静态目标签名。行只表达本对话的选择，实际权限在发送时核对。
export const assistantHostSelectionsTable = sqliteTable(
  'assistant_host_selections',
  {
    conversationId: text('conversation_id')
      .notNull()
      .references(() => assistantConversationsTable.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<HostSelectionKind>().notNull(),
    name: text('name').notNull(),
  },
  (t) => [primaryKey({ columns: [t.conversationId, t.kind, t.name] })],
);

export const assistantMcpGrantsTable = sqliteTable(
  'assistant_mcp_grants',
  {
    conversationId: text('conversation_id')
      .notNull()
      .references(() => assistantConversationsTable.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    tools: text('tools', { mode: 'json' }).$type<string[]>().notNull(),
    // 旧版仅记录服务器和工具名，首次核实原授权时才绑定实际连接目标。
    signature: text('signature'),
  },
  (t) => [primaryKey({ columns: [t.conversationId, t.name] })],
);

// 正文索引没有对象标识，且随讨论删除。只保留创建时的定位信息，状态由业务表提供。
export const assistantCollaborationSourcesTable = sqliteTable(
  'assistant_collaboration_sources',
  {
    kind: text('kind').$type<CollaborationSourceKind>().notNull(),
    id: text('id').notNull(),
    conversationId: text('conversation_id').notNull(),
    seq: integer('seq').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.kind, t.id] }),
    index('assistant_collaboration_sources_conversation_idx').on(t.conversationId),
  ],
);
