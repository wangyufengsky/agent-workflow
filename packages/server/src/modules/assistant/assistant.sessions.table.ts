import type { SessionMessageKind, SessionRequestStatus, SessionWaitMode, SessionWaitStatus } from '@aw/shared';
import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { assistantConversationsTable as chats, assistantTurnsTable as turns } from './assistant.table.ts';

// 联系许可是有方向的。审批快照与项目路径指纹绑定，不存仓库原文或聊天全文。
export const sessionGrants = sqliteTable(
  'assistant_session_grants',
  {
    id: text('id').primaryKey(),
    ownerId: text('owner_id')
      .notNull()
      .references(() => chats.id, { onDelete: 'cascade' }),
    projectId: text('project_id').notNull(),
    targetId: text('target_id'),
    branch: text('branch').notNull(),
    commit: text('commit_sha').notNull(),
    dirty: integer('dirty', { mode: 'boolean' }).notNull(),
    repoHash: text('repo_hash').notNull(),
    sessionId: text('session_id'),
    workspaceId: text('workspace_id'),
    scope: text('scope').notNull(),
    sourceHash: text('source_hash').notNull(),
    createdAt: integer('created_at').notNull(),
    revokedAt: integer('revoked_at'),
  },
  (t) => [
    index('session_grants_owner_idx').on(t.ownerId, t.revokedAt),
    index('session_grants_target_idx').on(t.targetId, t.revokedAt),
  ],
);

// 关系两端都能独立保留。删除一方时停止未完成工作，并清除对原文的访问。
export const sessionRequests = sqliteTable(
  'assistant_session_requests',
  {
    ordinal: integer('ordinal').primaryKey({ autoIncrement: true }),
    id: text('id').notNull().unique(),
    rootId: text('root_id').notNull(),
    previousId: text('previous_id'),
    parentId: text('parent_id'),
    ownerId: text('owner_id').notNull(),
    targetId: text('target_id').notNull(),
    grantId: text('grant_id').notNull(),
    ownerGeneration: integer('owner_generation').notNull(),
    targetGeneration: integer('target_generation').notNull(),
    sourceSeq: integer('source_seq'),
    clientKey: text('client_key').notNull(),
    intentHash: text('intent_hash').notNull(),
    projectId: text('project_id').notNull(),
    projectName: text('project_name').notNull(),
    branch: text('branch').notNull(),
    commit: text('commit_sha').notNull(),
    dirty: integer('dirty', { mode: 'boolean' }).notNull(),
    goal: text('goal').notNull(),
    expected: text('expected').notNull(),
    material: text('material'),
    retrievedAt: integer('retrieved_at'),
    status: text('status').$type<SessionRequestStatus>().notNull(),
    problem: text('problem'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    finishedAt: integer('finished_at'),
  },
  (t) => [
    uniqueIndex('session_requests_key_idx').on(t.ownerId, t.clientKey),
    index('session_requests_owner_idx').on(t.ownerId, t.updatedAt),
    index('session_requests_target_idx').on(t.targetId, t.updatedAt),
    index('session_requests_grant_idx').on(t.grantId, t.finishedAt),
    index('session_requests_root_idx').on(t.rootId),
    index('session_requests_parent_idx').on(t.parentId, t.finishedAt),
  ],
);
// 调查引用只存已获准回传的坐标，打开时重新验权并读取固定快照。
export const sessionCitations = sqliteTable(
  'assistant_session_citations',
  {
    requestId: text('request_id')
      .notNull()
      .references(() => sessionRequests.id, { onDelete: 'cascade' }),
    path: text('path').notNull(),
    start: integer('start').notNull(),
    end: integer('end').notNull(),
  },
  (t) => [primaryKey({ columns: [t.requestId, t.path, t.start, t.end] })],
);
export const sessionMessages = sqliteTable(
  'assistant_session_messages',
  {
    id: text('id').primaryKey(),
    requestId: text('request_id')
      .notNull()
      .references(() => sessionRequests.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    fromId: text('from_id').notNull(),
    toId: text('to_id').notNull(),
    clientKey: text('client_key').notNull(),
    intentHash: text('intent_hash').notNull(),
    kind: text('kind').$type<SessionMessageKind>().notNull(),
    replyTo: text('reply_to'),
    text: text('text').notNull(),
    unverified: text('unverified'),
    createdAt: integer('created_at').notNull(),
    late: integer('late', { mode: 'boolean' }).notNull(),
  },
  (t) => [
    uniqueIndex('session_messages_seq_idx').on(t.requestId, t.seq),
    uniqueIndex('session_messages_key_idx').on(t.fromId, t.clientKey),
  ],
);
export const sessionWaits = sqliteTable(
  'assistant_session_waits',
  {
    id: text('id').primaryKey(),
    ownerId: text('owner_id')
      .notNull()
      .references(() => chats.id, { onDelete: 'cascade' }),
    generation: integer('generation').notNull(),
    turnId: integer('turn_id'),
    sourceSeq: integer('source_seq'),
    workId: integer('work_id'),
    clientKey: text('client_key').notNull(),
    intentHash: text('intent_hash').notNull(),
    originId: text('origin_id'),
    rootId: text('root_id').notNull(),
    mode: text('mode').$type<SessionWaitMode>().notNull(),
    status: text('status').$type<SessionWaitStatus>().notNull(),
    reason: text('reason').notNull(),
    resumeInstruction: text('resume_instruction').notNull(),
    deadlineAt: integer('deadline_at'),
    createdAt: integer('created_at').notNull(),
    endedAt: integer('ended_at'),
    // 结算时已终止的成员。只存引用，展示和派发时仍需重新核验授权。
    settledIds: text('settled_ids', { mode: 'json' }).$type<string[]>(),
    problem: text('problem'),
  },
  (t) => [
    uniqueIndex('session_waits_key_idx').on(t.ownerId, t.clientKey),
    index('session_waits_owner_idx').on(t.ownerId, t.endedAt, t.createdAt),
    index('session_waits_due_idx').on(t.status, t.deadlineAt),
  ],
);
export const sessionMembers = sqliteTable(
  'assistant_session_members',
  {
    waitId: text('wait_id')
      .notNull()
      .references(() => sessionWaits.id, { onDelete: 'cascade' }),
    requestId: text('request_id').notNull(),
  },
  (t) => [primaryKey({ columns: [t.waitId, t.requestId] }), index('session_members_request_idx').on(t.requestId)],
);
// 一轮可能持有多个投递。根链按实际领取的轮次计数，不随任一参与者删除而重置。
export const sessionRootTurns = sqliteTable(
  'assistant_session_root_turns',
  {
    rootId: text('root_id').notNull(),
    turnId: integer('turn_id').notNull(),
    ownerId: text('owner_id').notNull(),
  },
  (t) => [primaryKey({ columns: [t.rootId, t.turnId] })],
);
export const sessionExtensions = sqliteTable(
  'assistant_session_extensions',
  {
    rootId: text('root_id').notNull(),
    ownerId: text('owner_id').notNull(),
    clientKey: text('client_key').notNull(),
    requestId: text('request_id').notNull(),
    afterTurns: integer('after_turns'),
  },
  (t) => [primaryKey({ columns: [t.ownerId, t.clientKey] }), index('session_extensions_root_idx').on(t.rootId)],
);

export const assistantReturns = sqliteTable('assistant_returns', {
  messageId: text('message_id').primaryKey(),
  conversationId: text('conversation_id')
    .notNull()
    .references(() => chats.id, { onDelete: 'cascade' }),
  text: text('text').notNull(),
  createdAt: integer('created_at').notNull(),
});

// 每个模型回合最多进行一次实际检查。先落预约，再读服务，断点后不凭缓存推断结果。
export const sessionObservations = sqliteTable(
  'assistant_session_observations',
  {
    turnId: integer('turn_id')
      .primaryKey()
      .references(() => turns.id, { onDelete: 'cascade' }),
    ownerId: text('owner_id')
      .notNull()
      .references(() => chats.id, { onDelete: 'cascade' }),
    rootTurn: integer('root_turn').notNull(),
    sourceSeq: integer('source_seq'),
    plan: text('plan'),
    authority: text('authority'),
    checkedAt: integer('checked_at').notNull(),
    evidence: text('evidence'),
    file: text('file'),
  },
  (t) => [index('session_observations_root_idx').on(t.rootTurn, t.turnId)],
);
