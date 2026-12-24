import type {
  AssistantConfirmationStatus,
  AssistantTurnEvent,
  AssistantTurnStatus,
  MemoryCandidateSourceKind,
  MemoryCandidateStatus,
} from '@aw/shared';
import { PermissionMode } from '@aw/shared';
import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { initiativesTable } from '../initiatives/initiatives.table.ts';
import { projectsTable } from '../projects/projects.table.ts';
import { tasksTable } from '../tasks/tasks.table.ts';
import { teamAnalysesTable } from '../team/team.table.ts';
import { assistantWorkspacesTable } from './assistant.development.table.ts';

/** 10 §4 assistant_conversations: one opencode session each, created with the first message. */
export const assistantConversationsTable = sqliteTable(
  'assistant_conversations',
  {
    id: text('id').primaryKey(),
    permissionMode: text('permission_mode').$type<PermissionMode>().notNull().default(PermissionMode.Ask),
    title: text('title').notNull(),
    pinned: integer('pinned', { mode: 'boolean' }).notNull().default(false),
    archived: integer('archived', { mode: 'boolean' }).notNull().default(false),
    model: text('model'),
    variant: text('variant'),
    searchBytes: integer('search_bytes').notNull().default(0),
    /** Kept even if the project is deleted, so it cannot become a general chat silently. */
    projectId: text('project_id'),
    workspaceId: text('workspace_id').references(() => assistantWorkspacesTable.id),
    agentId: text('agent_id'),
    opencodeSessionId: text('opencode_session_id'),
    /** 旧会话目录不可由 opencode 请求参数改变，首次恢复时迁到独立会话。 */
    isolated: integer('isolated', { mode: 'boolean' }).notNull().default(false),
    retiredSessionId: text('retired_session_id'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    index('assistant_conversations_session_idx').on(t.opencodeSessionId),
    index('assistant_conversations_updated_idx').on(t.updatedAt),
  ],
);

/** 持久化来源与会话的关联；同一来源的游标和待投递消息一起更新。 */
export const assistantSourcesTable = sqliteTable(
  'assistant_sources',
  {
    key: text('key').primaryKey(),
    conversationId: text('conversation_id')
      .notNull()
      .references(() => assistantConversationsTable.id, { onDelete: 'cascade' }),
    location: text('location').notNull(),
    label: text('label').notNull(),
    cursor: text('cursor').notNull(),
    openedAt: integer('opened_at').notNull(),
  },
  (t) => [index('assistant_sources_conversation_idx').on(t.conversationId, t.openedAt)],
);

/** 续接快照不依赖来源存活；交接只在首次用户消息被接受后消费。 */
export const assistantContinuationsTable = sqliteTable(
  'assistant_continuations',
  {
    conversationId: text('conversation_id')
      .primaryKey()
      .references(() => assistantConversationsTable.id, { onDelete: 'cascade' }),
    sourceConversationId: text('source_conversation_id').notNull(),
    requestId: text('request_id').notNull(),
    cutoffSeq: integer('cutoff_seq').notNull(),
    handoffText: text('handoff_text').notNull(),
    handoffKind: text('handoff_kind').$type<'summary' | 'recent'>().notNull(),
    attachmentIds: text('attachment_ids').notNull().default('[]'),
    draftText: text('draft_text'),
    createdAt: integer('created_at').notNull(),
    consumedAt: integer('consumed_at'),
  },
  (t) => [uniqueIndex('assistant_continuations_request_idx').on(t.requestId)],
);

/** 10 §4 assistant_confirmations: a write or critical call waiting for the user (15 §4). */
export const assistantConfirmationsTable = sqliteTable(
  'assistant_confirmations',
  {
    id: text('id').primaryKey(),
    conversationId: text('conversation_id')
      .notNull()
      .references(() => assistantConversationsTable.id, { onDelete: 'cascade' }),
    operationId: text('operation_id').notNull(),
    /** JSON: the input the operation runs with. */
    input: text('input').notNull(),
    status: text('status').$type<AssistantConfirmationStatus>().notNull(),
    /** JSON `AssistantConfirmationResult`, once confirmed. */
    result: text('result'),
    producedId: text('produced_id'),
    createdAt: integer('created_at').notNull(),
    resolvedAt: integer('resolved_at'),
  },
  (t) => [index('assistant_confirmations_conversation_idx').on(t.conversationId, t.createdAt)],
);

/** 待回传的应用消息：确认结果和入队在同一事务提交，模型接受后才移除。 */
export const assistantOutboxTable = sqliteTable(
  'assistant_outbox',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    conversationId: text('conversation_id')
      .notNull()
      .references(() => assistantConversationsTable.id, { onDelete: 'cascade' }),
    text: text('text').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('assistant_outbox_conversation_idx').on(t.conversationId, t.id)],
);

/** 任务归属与消费游标；任务或原对话删除时停止跟进。 */
export const assistantTaskFollowupsTable = sqliteTable(
  'assistant_task_followups',
  {
    taskId: text('task_id')
      .primaryKey()
      .references(() => tasksTable.id, { onDelete: 'cascade' }),
    conversationId: text('conversation_id')
      .notNull()
      .references(() => assistantConversationsTable.id, { onDelete: 'cascade' }),
    lastEventId: integer('last_event_id').notNull().default(0),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('assistant_task_followups_conversation_idx').on(t.conversationId)],
);

/** 助手发起的成员分析（33 §6）：结束后把报告发回发起它的对话；分析或对话删除时停止跟进。 */
export const assistantAnalysisFollowupsTable = sqliteTable(
  'assistant_analysis_followups',
  {
    analysisId: text('analysis_id')
      .primaryKey()
      .references(() => teamAnalysesTable.id, { onDelete: 'cascade' }),
    conversationId: text('conversation_id')
      .notNull()
      .references(() => assistantConversationsTable.id, { onDelete: 'cascade' }),
    /** The report (or the failure) was queued to the conversation. */
    reported: integer('reported', { mode: 'boolean' }).notNull().default(false),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('assistant_analysis_followups_conversation_idx').on(t.conversationId)],
);

/**
 * AI breakdowns of initiatives the assistant started (34 §10): the run's attempt, its initiative and the conversation
 * its outcome goes back to, like a member analysis (33 §6).
 */
export const assistantBreakdownFollowupsTable = sqliteTable(
  'assistant_breakdown_followups',
  {
    attemptId: text('attempt_id').primaryKey(),
    initiativeId: text('initiative_id')
      .notNull()
      .references(() => initiativesTable.id, { onDelete: 'cascade' }),
    conversationId: text('conversation_id')
      .notNull()
      .references(() => assistantConversationsTable.id, { onDelete: 'cascade' }),
    /** The outcome was queued to the conversation, or a newer run took the initiative over. */
    reported: integer('reported', { mode: 'boolean' }).notNull().default(false),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('assistant_breakdown_followups_initiative_idx').on(t.initiativeId)],
);

/** 每次外部发送前持久化，未报告 tokens 保持 NULL；结束只能经助手轮次状态机。 */
export const assistantTurnsTable = sqliteTable(
  'assistant_turns',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    conversationId: text('conversation_id')
      .notNull()
      .references(() => assistantConversationsTable.id, { onDelete: 'cascade' }),
    source: text('source').$type<'user' | 'app'>().notNull(),
    status: text('status').$type<AssistantTurnStatus>().notNull(),
    endReason: text('end_reason').$type<AssistantTurnEvent>(),
    model: text('model'),
    variant: text('variant'),
    startedAt: integer('started_at').notNull(),
    endedAt: integer('ended_at'),
    elapsedMs: integer('elapsed_ms'),
    tokensInput: integer('tokens_input'),
    tokensOutput: integer('tokens_output'),
    timeoutMs: integer('timeout_ms').notNull(),
    developmentAgent: text('development_agent'),
    permissionMode: text('permission_mode').$type<PermissionMode>(),
    /** JSON：跨重放识别已记录的步骤，以及将迟到用量归回原轮次。 */
    messageIds: text('message_ids').notNull(),
    stepIds: text('step_ids').notNull(),
  },
  (t) => [
    index('assistant_turns_conversation_idx').on(t.conversationId, t.startedAt),
    index('assistant_turns_status_idx').on(t.status),
  ],
);

export const assistantMemoriesTable = sqliteTable(
  'assistant_memories',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').references(() => projectsTable.id, { onDelete: 'cascade' }),
    content: text('content').notNull(),
    sourceConversationId: text('source_conversation_id').references(() => assistantConversationsTable.id, {
      onDelete: 'set null',
    }),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [index('assistant_memories_project_updated_idx').on(t.projectId, t.updatedAt)],
);

/** 从任务复盘与代码审查自动提炼的项目经验候选，经用户确认后转为正式项目记忆。 */
export const assistantMemoryCandidatesTable = sqliteTable(
  'assistant_memory_candidates',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projectsTable.id, { onDelete: 'cascade' }),
    sourceKind: text('source_kind').$type<MemoryCandidateSourceKind>().notNull(),
    sourceId: text('source_id').notNull(),
    sourceLabel: text('source_label').notNull(),
    content: text('content').notNull(),
    fingerprint: text('fingerprint').notNull(),
    status: text('status').$type<MemoryCandidateStatus>().notNull(),
    memoryId: text('memory_id').references(() => assistantMemoriesTable.id, { onDelete: 'set null' }),
    createdAt: integer('created_at').notNull(),
    resolvedAt: integer('resolved_at'),
  },
  (t) => [
    index('assistant_memory_candidates_project_status_idx').on(t.projectId, t.status, t.createdAt),
    index('assistant_memory_candidates_source_idx').on(t.sourceKind, t.sourceId),
    uniqueIndex('assistant_memory_candidates_dedupe_idx').on(t.sourceKind, t.sourceId, t.fingerprint),
  ],
);

/** 从 JSONL 按需重建，只索引用户和助手的可见正文。 */
export const assistantSearchTable = sqliteTable(
  'assistant_search',
  {
    conversationId: text('conversation_id')
      .notNull()
      .references(() => assistantConversationsTable.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    partId: text('part_id'),
    content: text('content').notNull(),
  },
  (t) => [primaryKey({ columns: [t.conversationId, t.seq] })],
);

/** 只记录已经进入应用执行链的原生身份。回合、历史显示与模型回执的生命周期都短于业务副作用。 */
export const assistantAppCallsTable = sqliteTable(
  'assistant_app_calls',
  {
    conversationId: text('conversation_id')
      .notNull()
      .references(() => assistantConversationsTable.id, { onDelete: 'cascade' }),
    sessionId: text('session_id').notNull(),
    callId: text('call_id').notNull(),
  },
  (t) => [primaryKey({ columns: [t.conversationId, t.sessionId, t.callId] })],
);
