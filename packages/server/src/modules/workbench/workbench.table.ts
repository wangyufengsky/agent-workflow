import type {
  WorkbenchNoteSource,
  WorkbenchReportKind,
  WorkbenchReportStatus,
  WorkbenchReportTrigger,
  WorkbenchTemplateKind,
  WorkbenchTodoPriority,
  WorkbenchTodoStatus,
} from '@aw/shared';
import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { assistantConversationsTable } from '../assistant/assistant.table.ts';
import { projectsTable } from '../projects/projects.table.ts';
import { tasksTable } from '../tasks/tasks.table.ts';

export const workbenchJournalsTable = sqliteTable('workbench_journals', {
  date: text('date').primaryKey(),
  content: text('content').notNull().default(''),
  excludedActivityKeysJson: text('excluded_activity_keys_json').notNull().default('[]'),
  updatedAt: integer('updated_at').notNull(),
});

export const workbenchTodosTable = sqliteTable(
  'workbench_todos',
  {
    id: text('id').primaryKey(),
    date: text('date').notNull(),
    title: text('title').notNull(),
    note: text('note').notNull().default(''),
    status: text('status').$type<WorkbenchTodoStatus>().notNull().default('todo'),
    priority: text('priority').$type<WorkbenchTodoPriority>().notNull().default('normal'),
    projectId: text('project_id').references(() => projectsTable.id, { onDelete: 'set null' }),
    linkedTaskId: text('linked_task_id').references(() => tasksTable.id, { onDelete: 'set null' }),
    linkedConversationId: text('linked_conversation_id').references(() => assistantConversationsTable.id, {
      onDelete: 'set null',
    }),
    sourceLabel: text('source_label'),
    completedAt: integer('completed_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    index('workbench_todos_date_status_idx').on(t.date, t.status),
    index('workbench_todos_project_idx').on(t.projectId),
    index('workbench_todos_updated_idx').on(t.updatedAt),
  ],
);

export const workbenchNotesTable = sqliteTable(
  'workbench_notes',
  {
    id: text('id').primaryKey(),
    title: text('title').notNull(),
    content: text('content').notNull().default(''),
    tagsJson: text('tags_json').notNull().default('[]'),
    projectId: text('project_id').references(() => projectsTable.id, { onDelete: 'set null' }),
    pinned: integer('pinned', { mode: 'boolean' }).notNull().default(false),
    sourceType: text('source_type').$type<WorkbenchNoteSource>().notNull().default('manual'),
    sourceId: text('source_id'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    index('workbench_notes_pinned_updated_idx').on(t.pinned, t.updatedAt),
    index('workbench_notes_project_idx').on(t.projectId),
  ],
);

export const workbenchTemplatesTable = sqliteTable(
  'workbench_templates',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    kind: text('kind').$type<WorkbenchTemplateKind>().notNull(),
    sectionsJson: text('sections_json').notNull(),
    prompt: text('prompt').notNull().default(''),
    isDefault: integer('is_default', { mode: 'boolean' }).notNull().default(false),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [index('workbench_templates_kind_idx').on(t.kind)],
);

export const workbenchReportsTable = sqliteTable(
  'workbench_reports',
  {
    id: text('id').primaryKey(),
    kind: text('kind').$type<WorkbenchReportKind>().notNull(),
    periodStart: text('period_start').notNull(),
    periodEnd: text('period_end').notNull(),
    title: text('title').notNull(),
    templateId: text('template_id').notNull(),
    templateName: text('template_name').notNull(),
    status: text('status').$type<WorkbenchReportStatus>().notNull().default('draft'),
    content: text('content').notNull(),
    evidenceJson: text('evidence_json').notNull().default('[]'),
    tomorrowSuggestionsJson: text('tomorrow_suggestions_json').notNull().default('[]'),
    sourceConversationId: text('source_conversation_id').references(() => assistantConversationsTable.id, {
      onDelete: 'set null',
    }),
    trigger: text('trigger').$type<WorkbenchReportTrigger>().notNull(),
    // 升级前的记录无法区分是否手改，全部保留人工保护。
    manuallyEdited: integer('manually_edited', { mode: 'boolean' }).notNull().default(true),
    evidenceAt: integer('evidence_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    index('workbench_reports_period_idx').on(t.kind, t.periodStart, t.periodEnd),
    index('workbench_reports_status_updated_idx').on(t.status, t.updatedAt),
  ],
);
