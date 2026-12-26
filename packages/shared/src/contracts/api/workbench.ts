import { z } from 'zod';
import { WORKBENCH_DATE_RE } from '../../constants/workbench.ts';
import {
  workbenchActivityKindSchema,
  workbenchNoteSourceSchema,
  workbenchReportKindSchema,
  workbenchReportStatusSchema,
  workbenchReportTriggerSchema,
  workbenchTemplateKindSchema,
  workbenchTodoPrioritySchema,
  workbenchTodoStatusSchema,
} from '../../enums/workbench.ts';

export const workbenchDateSchema = z.string().regex(WORKBENCH_DATE_RE, 'Expected YYYY-MM-DD');

export const workbenchJournalSchema = z.object({
  date: workbenchDateSchema,
  content: z.string(),
  excludedActivityKeys: z.array(z.string()),
  updatedAt: z.number(),
});
export type WorkbenchJournalDTO = z.infer<typeof workbenchJournalSchema>;

const editTimestamp = z.number().int().nonnegative();

export const saveWorkbenchJournalInputSchema = z
  .object({
    date: workbenchDateSchema,
    updatedAt: editTimestamp.optional(),
    content: z.string().max(100_000).optional(),
    activity: z.object({ key: z.string().min(1), excluded: z.boolean() }).optional(),
  })
  .refine(({ content, updatedAt, activity }) =>
    activity ? content === undefined && updatedAt === undefined : content !== undefined && updatedAt !== undefined,
  );
export type SaveWorkbenchJournal = z.infer<typeof saveWorkbenchJournalInputSchema>;

export const appendWorkbenchJournalInputSchema = z.object({
  date: workbenchDateSchema,
  content: z.string().trim().min(1).max(20_000),
  heading: z.string().trim().max(120).optional(),
});

export const workbenchTodoSchema = z.object({
  id: z.string(),
  date: workbenchDateSchema,
  title: z.string(),
  note: z.string(),
  status: workbenchTodoStatusSchema,
  priority: workbenchTodoPrioritySchema,
  projectId: z.string().nullable(),
  linkedTaskId: z.string().nullable(),
  linkedConversationId: z.string().nullable(),
  sourceLabel: z.string().nullable(),
  completedAt: z.number().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type WorkbenchTodoDTO = z.infer<typeof workbenchTodoSchema>;

export const listWorkbenchTodosQuerySchema = z.object({
  ids: z.string().min(1).optional(),
  date: workbenchDateSchema.optional(),
  from: workbenchDateSchema.optional(),
  to: workbenchDateSchema.optional(),
  projectId: z.string().min(1).optional(),
  status: workbenchTodoStatusSchema.optional(),
});

export const workbenchTodoTitleSchema = z.string().trim().min(1).max(400);

export const upsertWorkbenchTodoInputSchema = z.object({
  id: z.string().min(1).optional(),
  date: workbenchDateSchema.optional(),
  title: workbenchTodoTitleSchema.optional(),
  note: z.string().max(10_000).optional(),
  status: workbenchTodoStatusSchema.optional(),
  priority: workbenchTodoPrioritySchema.optional(),
  projectId: z.string().min(1).nullable().optional(),
  linkedTaskId: z.string().min(1).nullable().optional(),
  linkedConversationId: z.string().min(1).nullable().optional(),
  sourceLabel: z.string().trim().max(80).nullable().optional(),
});

export const carryOverTodosInputSchema = z.object({
  ids: z.array(z.string().min(1)).min(1).max(100),
  targetDate: workbenchDateSchema,
});

export const workbenchNoteSchema = z.object({
  id: z.string(),
  title: z.string(),
  content: z.string(),
  tags: z.array(z.string()),
  projectId: z.string().nullable(),
  pinned: z.boolean(),
  sourceType: workbenchNoteSourceSchema,
  sourceId: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type WorkbenchNoteDTO = z.infer<typeof workbenchNoteSchema>;

export const listWorkbenchNotesQuerySchema = z.object({
  id: z.string().min(1).optional(),
  projectId: z.string().min(1).optional(),
  tag: z.string().min(1).optional(),
  pinnedOnly: z.boolean().optional(),
});

export const saveWorkbenchNoteInputSchema = z.object({
  id: z.string().min(1).optional(),
  title: z.string().trim().max(200),
  updatedAt: editTimestamp.optional(),
  content: z.string().max(100_000),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  projectId: z.string().min(1).nullable().optional(),
  pinned: z.boolean().optional(),
  sourceType: workbenchNoteSourceSchema.optional(),
  sourceId: z.string().min(1).nullable().optional(),
  append: z.boolean().optional(),
});
export type SaveWorkbenchNote = z.infer<typeof saveWorkbenchNoteInputSchema>;

export const workbenchTemplateSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: workbenchTemplateKindSchema,
  sections: z.array(z.string()),
  prompt: z.string(),
  builtin: z.boolean(),
  isDefault: z.boolean(),
  createdAt: z.number().nullable(),
  updatedAt: z.number().nullable(),
});
export type WorkbenchTemplateDTO = z.infer<typeof workbenchTemplateSchema>;

export const listWorkbenchTemplatesQuerySchema = z.object({
  kind: workbenchTemplateKindSchema.optional(),
});

export const upsertWorkbenchTemplateInputSchema = z.object({
  id: z.string().min(1).optional(),
  name: z.string().trim().min(1).max(80).optional(),
  kind: workbenchTemplateKindSchema.optional(),
  sections: z.array(z.string().trim().min(1).max(80)).min(1).max(16).optional(),
  prompt: z.string().max(4_000).optional(),
  isDefault: z.boolean().optional(),
});

export const workbenchEvidenceItemSchema = z.object({
  key: z.string(),
  kind: workbenchActivityKindSchema,
  ref: z.string(),
  title: z.string(),
  summary: z.string(),
  projectId: z.string().nullable(),
});
export type WorkbenchEvidenceItemDTO = z.infer<typeof workbenchEvidenceItemSchema>;

// 旧版模型可以返回超过 20 条建议，按待办生成的旧条目也可能超过 300 字。只有新提交受这两项限制。
const suggestionText = z.string().refine((text) => text.trim().length > 0);
const suggestion = z.strictObject({ text: suggestionText, todoId: z.string().min(1).optional() });
const reportSuggestions = z.array(suggestion.extend({ text: suggestionText.max(300) })).max(20);

export const arrangeWorkbenchTomorrowInputSchema = z.object({
  id: z.string().min(1),
  updatedAt: editTimestamp,
  positions: z.array(z.number().int().nonnegative()).min(1),
});
export type ArrangeWorkbenchTomorrow = z.infer<typeof arrangeWorkbenchTomorrowInputSchema>;

export const workbenchReportSchema = z.object({
  id: z.string(),
  kind: workbenchReportKindSchema,
  periodStart: workbenchDateSchema,
  periodEnd: workbenchDateSchema,
  title: z.string(),
  templateId: z.string(),
  templateName: z.string(),
  status: workbenchReportStatusSchema,
  content: z.string(),
  evidence: z.array(workbenchEvidenceItemSchema),
  tomorrowSuggestions: z.array(suggestion),
  sourceConversationId: z.string().nullable(),
  trigger: workbenchReportTriggerSchema,
  manuallyEdited: z.boolean(),
  evidenceAt: editTimestamp.nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type WorkbenchReportDTO = z.infer<typeof workbenchReportSchema>;

export const listWorkbenchReportsQuerySchema = z.object({
  periodStart: workbenchDateSchema.optional(),
  periodEnd: workbenchDateSchema.optional(),
  kind: workbenchReportKindSchema.optional(),
  status: workbenchReportStatusSchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

export type ListWorkbenchReports = z.infer<typeof listWorkbenchReportsQuerySchema>;

const reportTitle = z.string().trim().min(1).max(160);
const reportBody = z.string().trim().min(1).max(100_000);
const reportKeys = z.array(z.string().min(1)).min(1).max(200);

export const workbenchReportResultSchema = z.strictObject({
  title: reportTitle,
  content: reportBody,
  evidenceKeys: reportKeys,
  tomorrowSuggestions: reportSuggestions,
});
export type WorkbenchReportResult = z.infer<typeof workbenchReportResultSchema>;

export const saveWorkbenchReportDraftInputSchema = z.object({
  id: z.string().min(1).optional(),
  kind: workbenchReportKindSchema,
  periodStart: workbenchDateSchema,
  periodEnd: workbenchDateSchema,
  title: reportTitle,
  templateId: z.string().min(1).optional(),
  content: reportBody,
  evidenceKeys: reportKeys.optional(),
  projectIds: z.array(z.string().min(1)).max(50).optional(),
  tomorrowSuggestions: reportSuggestions.optional(),
  updatedAt: editTimestamp.optional(),
});
export type SaveWorkbenchReportDraft = z.infer<typeof saveWorkbenchReportDraftInputSchema>;

export const updateWorkbenchReportInputSchema = z
  .object({
    id: z.string().min(1),
    updatedAt: editTimestamp,
    title: reportTitle.optional(),
    content: z.string().max(100_000).optional(),
    tomorrowSuggestions: reportSuggestions.optional(),
  })
  .refine(
    ({ title, content, tomorrowSuggestions }) =>
      title !== undefined || content !== undefined || tomorrowSuggestions !== undefined,
  );
export type UpdateWorkbenchReport = z.infer<typeof updateWorkbenchReportInputSchema>;

export const generateWorkbenchReportInputSchema = z.object({
  kind: workbenchTemplateKindSchema,
  periodStart: workbenchDateSchema,
  periodEnd: workbenchDateSchema,
  templateId: z.string().min(1).optional(),
  reportId: z.string().min(1).optional(),
  updatedAt: editTimestamp.optional(),
  projectIds: z.array(z.string().min(1)).max(50).optional(),
});
export type GenerateWorkbenchReport = z.infer<typeof generateWorkbenchReportInputSchema>;

export const workbenchActivityItemSchema = z.object({
  key: z.string(),
  kind: workbenchActivityKindSchema,
  at: z.number(),
  date: workbenchDateSchema,
  time: z.string(),
  projectId: z.string().nullable(),
  projectName: z.string().nullable(),
  ref: z.string(),
  title: z.string(),
  summary: z.string(),
  status: z.string().optional(),
  excluded: z.boolean(),
});
export type WorkbenchActivityItemDTO = z.infer<typeof workbenchActivityItemSchema>;

export const workbenchActivityQuerySchema = z.object({
  from: workbenchDateSchema,
  to: workbenchDateSchema,
  projectIds: z.string().optional(),
  reportKind: workbenchTemplateKindSchema.optional(),
  reportId: z.string().min(1).optional(),
  templateId: z.string().min(1).optional(),
  includeExcluded: z.union([z.boolean(), z.enum(['true', 'false']).transform((v) => v === 'true')]).optional(),
});

export const workbenchReportFactsSchema = z.object({
  kind: workbenchTemplateKindSchema,
  periodStart: workbenchDateSchema,
  periodEnd: workbenchDateSchema,
  projectIds: z.array(z.string()),
  template: workbenchTemplateSchema,
  current: workbenchReportSchema.nullable(),
  evidenceAt: editTimestamp.nullable(),
  journals: z.array(workbenchJournalSchema),
  todos: z.array(workbenchTodoSchema),
});
export type WorkbenchReportFacts = z.infer<typeof workbenchReportFactsSchema>;

export const workbenchActivityResponseSchema = z.object({
  report: workbenchReportFactsSchema.optional(),
  from: workbenchDateSchema,
  to: workbenchDateSchema,
  total: z.number().int().min(0),
  truncated: z.boolean(),
  items: z.array(workbenchActivityItemSchema),
  countsByKind: z.record(z.string(), z.number().int().min(0)),
});
export type WorkbenchActivityResponse = z.infer<typeof workbenchActivityResponseSchema>;

export const workbenchDayResponseSchema = z.object({
  date: workbenchDateSchema,
  journal: workbenchJournalSchema,
  todos: z.array(workbenchTodoSchema),
  yesterdayUnfinished: z.array(workbenchTodoSchema),
  activity: workbenchActivityResponseSchema,
  latestDailyReport: workbenchReportSchema.nullable(),
  latestWeeklyReport: workbenchReportSchema.nullable(),
  reportsWithNewEvidence: z.array(z.string()),
});
export type WorkbenchDayResponse = z.infer<typeof workbenchDayResponseSchema>;

export const workbenchSearchQuerySchema = z.object({
  q: z.string().trim().min(1).max(200),
  limit: z.coerce.number().int().min(1).max(50).optional(),
});

export const workbenchSearchHitSchema = z.object({
  kind: z.enum(['note', 'journal', 'todo', 'report']),
  id: z.string(),
  date: z.string().nullable(),
  title: z.string(),
  snippet: z.string(),
  updatedAt: z.number(),
});
export type WorkbenchSearchHitDTO = z.infer<typeof workbenchSearchHitSchema>;

export const workbenchSearchResponseSchema = z.object({
  query: z.string(),
  notes: z.array(workbenchSearchHitSchema),
  journals: z.array(workbenchSearchHitSchema),
  todos: z.array(workbenchSearchHitSchema),
  reports: z.array(workbenchSearchHitSchema),
});
export type WorkbenchSearchResponse = z.infer<typeof workbenchSearchResponseSchema>;

export const workbenchExportFileSchema = z.object({
  path: z.string(),
  content: z.string(),
});
export type WorkbenchExportFileDTO = z.infer<typeof workbenchExportFileSchema>;

export const workbenchExportPreviewResponseSchema = z.object({
  files: z.array(workbenchExportFileSchema),
  truncated: z.boolean(),
});

export const workbenchExportMarkdownInputSchema = z.object({
  targetDir: z.string().trim().min(1),
  overwrite: z.boolean().optional(),
});

export const workbenchExportMarkdownResponseSchema = z.object({
  written: z.array(z.string()),
  conflicts: z.array(z.string()),
  targetDir: z.string(),
});
export type WorkbenchExportMarkdownResponse = z.infer<typeof workbenchExportMarkdownResponseSchema>;
