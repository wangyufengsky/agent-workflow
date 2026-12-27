import type {
  ConditionProgress,
  ConditionWaitInput,
  ConditionWaitReason,
  ConditionWaitStatus,
  SessionScheduleKind,
  SessionScheduleStatus,
  SessionWaitStatus,
} from '@aw/shared';
import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { assistantConversationsTable } from './assistant.table.ts';

export const assistantWaits = sqliteTable(
  'assistant_waits',
  {
    id: text('id').primaryKey(),
    conversationId: text('conversation_id')
      .notNull()
      .references(() => assistantConversationsTable.id, { onDelete: 'cascade' }),
    wakeAt: integer('wake_at').notNull(),
    reason: text('reason').notNull(),
    status: text('status').$type<SessionWaitStatus>().notNull(),
    createdAt: integer('created_at').notNull(),
    settledAt: integer('settled_at'),
  },
  (t) => [
    index('assistant_waits_conversation_idx').on(t.conversationId),
    index('assistant_waits_due_idx').on(t.status, t.wakeAt),
  ],
);

export const assistantSessionSchedules = sqliteTable(
  'assistant_session_schedules',
  {
    id: text('id').primaryKey(),
    conversationId: text('conversation_id')
      .notNull()
      .references(() => assistantConversationsTable.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    prompt: text('prompt').notNull(),
    kind: text('kind').$type<SessionScheduleKind>().notNull(),
    spec: text('spec').notNull(),
    status: text('status').$type<SessionScheduleStatus>().notNull(),
    nextRunAt: integer('next_run_at'),
    lastRunAt: integer('last_run_at'),
    runCount: integer('run_count').notNull().default(0),
    maxRuns: integer('max_runs'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    index('assistant_session_schedules_conversation_idx').on(t.conversationId),
    index('assistant_session_schedules_due_idx').on(t.status, t.nextRunAt),
  ],
);

// 一条明确的用户发言最多登记一次。待发状态由 outbox 中的来源决定。
export const assistantConditionWaits = sqliteTable(
  'assistant_condition_waits',
  {
    id: text('id').primaryKey(),
    conversationId: text('conversation_id')
      .notNull()
      .references(() => assistantConversationsTable.id, { onDelete: 'cascade' }),
    sourceSeq: integer('source_seq').notNull(),
    request: text('request', { mode: 'json' }).$type<ConditionWaitInput>().notNull(),
    progress: text('progress', { mode: 'json' }).$type<ConditionProgress>().notNull(),
    expiresAt: integer('expires_at'),
    status: text('status').$type<ConditionWaitStatus>().notNull(),
    reason: text('reason').$type<ConditionWaitReason>(),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    uniqueIndex('assistant_condition_waits_source_idx').on(t.conversationId, t.sourceSeq),
    index('assistant_condition_waits_due_idx').on(t.status, t.expiresAt),
  ],
);
