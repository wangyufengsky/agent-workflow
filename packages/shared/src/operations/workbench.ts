import { z } from 'zod';
import {
  appendWorkbenchJournalInputSchema,
  arrangeWorkbenchTomorrowInputSchema,
  carryOverTodosInputSchema,
  generateWorkbenchReportInputSchema,
  listWorkbenchNotesQuerySchema,
  listWorkbenchReportsQuerySchema,
  listWorkbenchTemplatesQuerySchema,
  listWorkbenchTodosQuerySchema,
  saveWorkbenchJournalInputSchema,
  saveWorkbenchNoteInputSchema,
  saveWorkbenchReportDraftInputSchema,
  updateWorkbenchReportInputSchema,
  upsertWorkbenchTemplateInputSchema,
  upsertWorkbenchTodoInputSchema,
  workbenchActivityQuerySchema,
  workbenchActivityResponseSchema,
  workbenchDateSchema,
  workbenchDayResponseSchema,
  workbenchExportMarkdownInputSchema,
  workbenchExportMarkdownResponseSchema,
  workbenchExportPreviewResponseSchema,
  workbenchJournalSchema,
  workbenchNoteSchema,
  workbenchReportSchema,
  workbenchSearchQuerySchema,
  workbenchSearchResponseSchema,
  workbenchTemplateSchema,
  workbenchTodoSchema,
} from '../contracts/api/workbench.ts';
import { OperationRisk } from '../enums/system.ts';
import { defineOperationContract } from './define.ts';

const assistantRead = {
  expose: { palette: false, assistant: true },
  risk: OperationRisk.Read,
  credentialFields: [],
} as const;
const assistantWrite = {
  expose: { palette: false, assistant: true },
  risk: OperationRisk.Write,
  credentialFields: [],
} as const;
const assistantCritical = {
  expose: { palette: false, assistant: true },
  risk: OperationRisk.Critical,
  credentialFields: [],
} as const;
const uiOnly = { expose: { palette: false, assistant: false }, credentialFields: [] } as const;

export const getWorkbenchDayOp = defineOperationContract({
  ...assistantRead,
  id: 'workbench.getDay',
  title: 'op.workbench.getDay',
  description:
    'Read one day of the personal workbench (journal, todos, carried-over items, and deterministic activity)',
  input: z.object({ date: workbenchDateSchema }),
  output: workbenchDayResponseSchema,
  http: { method: 'GET', path: '/workbench/day' },
});

export const getWorkbenchActivityOp = defineOperationContract({
  ...assistantRead,
  id: 'workbench.activity',
  title: 'op.workbench.activity',
  description:
    'Read work activity over a date range. For a report set reportKind to get the eligible evidence, journals, todos, template and existing report together. Use reportId to disambiguate.',
  input: workbenchActivityQuerySchema,
  output: workbenchActivityResponseSchema,
  http: { method: 'GET', path: '/workbench/activity' },
});

export const listWorkbenchTodosOp = defineOperationContract({
  ...assistantRead,
  id: 'workbench.listTodos',
  title: 'op.workbench.listTodos',
  description: 'List personal workbench todos filtered by comma-separated ids, date, range, project, or status',
  input: listWorkbenchTodosQuerySchema,
  output: z.object({ items: z.array(workbenchTodoSchema) }),
  http: { method: 'GET', path: '/workbench/todos' },
});

export const listWorkbenchNotesOp = defineOperationContract({
  ...assistantRead,
  id: 'workbench.listNotes',
  title: 'op.workbench.listNotes',
  description: 'List personal workbench topic notes',
  input: listWorkbenchNotesQuerySchema,
  output: z.object({ items: z.array(workbenchNoteSchema) }),
  http: { method: 'GET', path: '/workbench/notes' },
});

export const listWorkbenchReportsOp = defineOperationContract({
  ...assistantRead,
  id: 'workbench.listReports',
  title: 'op.workbench.listReports',
  description: 'List daily, weekly, and custom reports in the personal workbench',
  input: listWorkbenchReportsQuerySchema,
  output: z.object({ items: z.array(workbenchReportSchema) }),
  http: { method: 'GET', path: '/workbench/reports' },
});

export const getWorkbenchReportOp = defineOperationContract({
  ...assistantRead,
  id: 'workbench.getReport',
  title: 'op.workbench.getReport',
  description: 'Read a single personal workbench report with its evidence snapshot',
  input: z.object({ id: z.string().min(1) }),
  output: workbenchReportSchema,
  http: { method: 'GET', path: '/workbench/reports/:id' },
});

export const listWorkbenchTemplatesOp = defineOperationContract({
  ...assistantRead,
  id: 'workbench.listTemplates',
  title: 'op.workbench.listTemplates',
  description: 'List built-in and custom daily/weekly report templates',
  input: listWorkbenchTemplatesQuerySchema,
  output: z.object({ items: z.array(workbenchTemplateSchema) }),
  http: { method: 'GET', path: '/workbench/templates' },
});

export const searchWorkbenchOp = defineOperationContract({
  ...assistantRead,
  id: 'workbench.search',
  title: 'op.workbench.search',
  description: 'Search personal workbench notes, journals, todos, and reports via SQLite FTS5',
  input: workbenchSearchQuerySchema,
  output: workbenchSearchResponseSchema,
  http: { method: 'GET', path: '/workbench/search' },
});

export const appendWorkbenchJournalOp = defineOperationContract({
  ...assistantWrite,
  id: 'workbench.appendJournal',
  title: 'op.workbench.appendJournal',
  description: 'Append a Markdown section or note to a daily journal without overwriting existing text',
  input: appendWorkbenchJournalInputSchema,
  output: workbenchJournalSchema,
  http: { method: 'POST', path: '/workbench/journals/:date/append' },
});

export const upsertWorkbenchTodoOp = defineOperationContract({
  ...assistantWrite,
  id: 'workbench.upsertTodo',
  title: 'op.workbench.upsertTodo',
  description: 'Create or update a personal workbench todo item',
  assistantOmit: ['linkedConversationId', 'linkedTaskId'],
  input: upsertWorkbenchTodoInputSchema,
  output: workbenchTodoSchema,
  http: { method: 'POST', path: '/workbench/todos/upsert' },
});

export const saveWorkbenchNoteOp = defineOperationContract({
  ...assistantWrite,
  id: 'workbench.saveNote',
  title: 'op.workbench.saveNote',
  description: 'Create a personal note without id, or add to an existing note by id with append: true',
  assistantOmit: ['updatedAt'],
  input: saveWorkbenchNoteInputSchema,
  output: workbenchNoteSchema,
  http: { method: 'POST', path: '/workbench/notes/save' },
});

export const saveWorkbenchReportDraftOp = defineOperationContract({
  ...assistantWrite,
  id: 'workbench.saveReportDraft',
  title: 'op.workbench.saveReportDraft',
  description:
    'Save a report from workbench_activity with reportKind in this turn. Use report.current.id for updates and report.template.id as templateId. Copy report.projectIds if comparing scopes. Cite evidenceKeys from items, journal:YYYY-MM-DD or todo:<id>. Preserve corrections and restrictions. In tomorrowSuggestions use {text, todoId} with the exact report.todos id for existing items and {text} only for new suggestions. Keep internal IDs out of report prose. For report.current.manuallyEdited, call this tool once to show the user the proposed edit for confirmation before writing. Do not ask for a second confirmation in chat',
  assistantOmit: ['updatedAt'],
  input: saveWorkbenchReportDraftInputSchema,
  output: workbenchReportSchema,
  http: { method: 'POST', path: '/workbench/reports/draft' },
});

export const upsertWorkbenchTemplateOp = defineOperationContract({
  ...assistantWrite,
  id: 'workbench.upsertTemplate',
  title: 'op.workbench.upsertTemplate',
  description: 'Create or update a custom daily/weekly report template, or set a template as default',
  input: upsertWorkbenchTemplateInputSchema,
  output: workbenchTemplateSchema,
  http: { method: 'POST', path: '/workbench/templates/upsert' },
});

export const finalizeWorkbenchReportOp = defineOperationContract({
  ...assistantWrite,
  id: 'workbench.finalizeReport',
  title: 'op.workbench.finalizeReport',
  description: 'Mark a draft report as finalized',
  assistantOmit: ['updatedAt'],
  input: z.object({ id: z.string().min(1), updatedAt: z.number().int().nonnegative().optional() }),
  output: workbenchReportSchema,
  http: { method: 'POST', path: '/workbench/reports/:id/finalize' },
});

export const deleteWorkbenchTodoOp = defineOperationContract({
  ...assistantCritical,
  id: 'workbench.deleteTodo',
  title: 'op.workbench.deleteTodo',
  description: 'Delete a personal workbench todo item',
  input: z.object({ id: z.string().min(1) }),
  output: z.void(),
  http: { method: 'DELETE', path: '/workbench/todos/:id' },
});

export const deleteWorkbenchNoteOp = defineOperationContract({
  ...assistantCritical,
  id: 'workbench.deleteNote',
  title: 'op.workbench.deleteNote',
  description: 'Delete a personal workbench note',
  input: z.object({ id: z.string().min(1) }),
  output: z.void(),
  http: { method: 'DELETE', path: '/workbench/notes/:id' },
});

export const deleteWorkbenchTemplateOp = defineOperationContract({
  ...assistantCritical,
  id: 'workbench.deleteTemplate',
  title: 'op.workbench.deleteTemplate',
  description: 'Delete a custom report template (built-in templates cannot be deleted)',
  input: z.object({ id: z.string().min(1) }),
  output: z.void(),
  http: { method: 'DELETE', path: '/workbench/templates/:id' },
});

// UI-direct operations
export const saveWorkbenchJournalOp = defineOperationContract({
  ...uiOnly,
  id: 'workbench.saveJournal',
  title: 'op.workbench.saveJournal',
  description: 'Save a daily journal at its current version or change one activity exclusion',
  input: saveWorkbenchJournalInputSchema,
  output: workbenchJournalSchema,
  risk: OperationRisk.Write,
  http: { method: 'PUT', path: '/workbench/journals/:date' },
});

export const carryOverWorkbenchTodosOp = defineOperationContract({
  ...uiOnly,
  id: 'workbench.carryOverTodos',
  title: 'op.workbench.carryOverTodos',
  description: 'Carry unfinished todos over to a target date',
  input: carryOverTodosInputSchema,
  output: z.object({ items: z.array(workbenchTodoSchema) }),
  risk: OperationRisk.Write,
  http: { method: 'POST', path: '/workbench/todos/carry-over' },
});

export const arrangeWorkbenchTomorrowOp = defineOperationContract({
  ...uiOnly,
  id: 'workbench.arrangeTomorrow',
  title: 'op.workbench.arrangeTomorrow',
  description: 'Arrange selected daily report suggestions for the following day',
  input: arrangeWorkbenchTomorrowInputSchema,
  output: workbenchReportSchema,
  risk: OperationRisk.Write,
  http: { method: 'POST', path: '/workbench/reports/:id/arrange' },
});

export const updateWorkbenchReportOp = defineOperationContract({
  ...uiOnly,
  id: 'workbench.updateReport',
  title: 'op.workbench.updateReport',
  description: 'Manually edit a report title, body, or tomorrow suggestions',
  input: updateWorkbenchReportInputSchema,
  output: workbenchReportSchema,
  risk: OperationRisk.Write,
  http: { method: 'PATCH', path: '/workbench/reports/:id' },
});

export const reopenWorkbenchReportOp = defineOperationContract({
  ...uiOnly,
  id: 'workbench.reopenReport',
  title: 'op.workbench.reopenReport',
  description: 'Reopen a finalized report back to draft status',
  input: z.object({ id: z.string().min(1) }),
  output: workbenchReportSchema,
  risk: OperationRisk.Write,
  http: { method: 'POST', path: '/workbench/reports/:id/reopen' },
});

export const deleteWorkbenchReportOp = defineOperationContract({
  ...uiOnly,
  id: 'workbench.deleteReport',
  title: 'op.workbench.deleteReport',
  description: 'Delete a personal workbench report',
  input: z.object({ id: z.string().min(1) }),
  output: z.void(),
  risk: OperationRisk.Critical,
  http: { method: 'DELETE', path: '/workbench/reports/:id' },
});

export const generateWorkbenchReportOp = defineOperationContract({
  ...uiOnly,
  id: 'workbench.generateReport',
  title: 'op.workbench.generateReport',
  description: 'Generate or re-organize a daily/weekly report draft from real activity and a selected template',
  input: generateWorkbenchReportInputSchema,
  output: workbenchReportSchema,
  risk: OperationRisk.Write,
  http: { method: 'POST', path: '/workbench/reports/generate' },
});

export const previewWorkbenchExportOp = defineOperationContract({
  ...uiOnly,
  id: 'workbench.previewExport',
  title: 'op.workbench.previewExport',
  description: 'Preview Markdown archive files for the personal workbench',
  input: z.object({}),
  output: workbenchExportPreviewResponseSchema,
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/workbench/export/preview' },
});

export const exportWorkbenchMarkdownOp = defineOperationContract({
  ...uiOnly,
  id: 'workbench.exportMarkdown',
  title: 'op.workbench.exportMarkdown',
  description: 'Export personal workbench data as Markdown files with YAML frontmatter into a chosen directory',
  input: workbenchExportMarkdownInputSchema,
  output: workbenchExportMarkdownResponseSchema,
  risk: OperationRisk.Write,
  http: { method: 'POST', path: '/workbench/export/markdown' },
});

export const workbenchOperationsContracts = [
  getWorkbenchDayOp,
  getWorkbenchActivityOp,
  listWorkbenchTodosOp,
  listWorkbenchNotesOp,
  listWorkbenchReportsOp,
  getWorkbenchReportOp,
  listWorkbenchTemplatesOp,
  searchWorkbenchOp,
  appendWorkbenchJournalOp,
  upsertWorkbenchTodoOp,
  saveWorkbenchNoteOp,
  saveWorkbenchReportDraftOp,
  upsertWorkbenchTemplateOp,
  finalizeWorkbenchReportOp,
  deleteWorkbenchTodoOp,
  deleteWorkbenchNoteOp,
  deleteWorkbenchTemplateOp,
  saveWorkbenchJournalOp,
  carryOverWorkbenchTodosOp,
  arrangeWorkbenchTomorrowOp,
  updateWorkbenchReportOp,
  reopenWorkbenchReportOp,
  deleteWorkbenchReportOp,
  generateWorkbenchReportOp,
  previewWorkbenchExportOp,
  exportWorkbenchMarkdownOp,
] as const;
