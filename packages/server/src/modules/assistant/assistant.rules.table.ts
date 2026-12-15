import {
  type RuleRunStatus,
  ruleReportSchema,
  ruleSpecSchema,
  type ScheduleRunTrigger,
  type SessionRuleStatus,
} from '@aw/shared';
import { sql } from 'drizzle-orm';
import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { ruleJson } from './assistant.rule-json.ts';
import { assistantConversationsTable as chats } from './assistant.table.ts';

// 规则不借用固定工作流的任务或执行权。私有规则、执行快照和重放键随会话删除。
export const sessionRules = sqliteTable(
  'assistant_session_rules',
  {
    ordinal: integer('ordinal').primaryKey({ autoIncrement: true }),
    id: text('id').notNull().unique(),
    ownerId: text('owner_id')
      .notNull()
      .references(() => chats.id, { onDelete: 'cascade' }),
    projectId: text('project_id'),
    scopeHash: text('scope_hash').notNull(),
    revision: integer('revision').notNull(),
    status: text('status').notNull().$type<SessionRuleStatus>(),
    spec: ruleJson('spec', ruleSpecSchema).notNull(),
    used: integer('used').notNull(),
    nextRunAt: integer('next_run_at'),
    wakeAt: integer('wake_at'),
    problem: text('problem'),
    zone: text('zone').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [index('session_rules_owner_idx').on(t.ownerId, t.ordinal), index('session_rules_due_idx').on(t.wakeAt)],
);

export const sessionRuleRuns = sqliteTable(
  'assistant_session_rule_runs',
  {
    ordinal: integer('ordinal').primaryKey({ autoIncrement: true }),
    id: text('id').notNull().unique(),
    ruleId: text('rule_id')
      .notNull()
      .references(() => sessionRules.id, { onDelete: 'cascade' }),
    revision: integer('revision').notNull(),
    spec: ruleJson('spec', ruleSpecSchema).notNull(),
    status: text('status').notNull().$type<RuleRunStatus>(),
    retryOf: text('retry_of'),
    trigger: text('run_trigger').notNull().$type<ScheduleRunTrigger>(),
    dueAt: integer('due_at').notNull(),
    missed: integer('missed').notNull(),
    startedAt: integer('started_at'),
    finishedAt: integer('finished_at'),
    turnId: integer('turn_id'),
    problem: text('problem'),
    report: ruleJson('report', ruleReportSchema),
    reportKey: text('report_key'),
  },
  (t) => [
    index('session_rule_runs_history_idx').on(t.ruleId, t.ordinal),
    uniqueIndex('session_rule_runs_open_idx').on(t.ruleId).where(sql`finished_at IS NULL`),
    uniqueIndex('session_rule_runs_tick_idx')
      .on(t.ruleId, t.revision, t.dueAt)
      .where(sql`run_trigger <> 'manual' AND status <> 'skipped'`),
  ],
);

export const sessionRuleCommands = sqliteTable(
  'assistant_session_rule_commands',
  {
    ownerId: text('owner_id')
      .notNull()
      .references(() => chats.id, { onDelete: 'cascade' }),
    clientKey: text('client_key').notNull(),
    ruleId: text('rule_id')
      .notNull()
      .references(() => sessionRules.id, { onDelete: 'cascade' }),
    intentHash: text('intent_hash').notNull(),
  },
  (t) => [primaryKey({ columns: [t.ownerId, t.clientKey] })],
);
