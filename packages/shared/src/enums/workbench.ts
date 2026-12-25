import { z } from 'zod';

export const WorkbenchTodoStatus = {
  Todo: 'todo',
  Doing: 'doing',
  Done: 'done',
  Snoozed: 'snoozed',
} as const;
export type WorkbenchTodoStatus = (typeof WorkbenchTodoStatus)[keyof typeof WorkbenchTodoStatus];
export const workbenchTodoStatusSchema = z.enum(WorkbenchTodoStatus);

export const WorkbenchTodoPriority = {
  Low: 'low',
  Normal: 'normal',
  High: 'high',
} as const;
export type WorkbenchTodoPriority = (typeof WorkbenchTodoPriority)[keyof typeof WorkbenchTodoPriority];
export const workbenchTodoPrioritySchema = z.enum(WorkbenchTodoPriority);

export const WorkbenchReportKind = {
  Daily: 'daily',
  Weekly: 'weekly',
  Custom: 'custom',
} as const;
export type WorkbenchReportKind = (typeof WorkbenchReportKind)[keyof typeof WorkbenchReportKind];
export const workbenchReportKindSchema = z.enum(WorkbenchReportKind);

export const WorkbenchReportStatus = {
  Draft: 'draft',
  Finalized: 'finalized',
} as const;
export type WorkbenchReportStatus = (typeof WorkbenchReportStatus)[keyof typeof WorkbenchReportStatus];
export const workbenchReportStatusSchema = z.enum(WorkbenchReportStatus);

export const WorkbenchReportTrigger = {
  Manual: 'manual',
  Agent: 'agent',
  Schedule: 'schedule',
} as const;
export type WorkbenchReportTrigger = (typeof WorkbenchReportTrigger)[keyof typeof WorkbenchReportTrigger];
export const workbenchReportTriggerSchema = z.enum(WorkbenchReportTrigger);

export const WorkbenchNoteSource = {
  Manual: 'manual',
  Capture: 'capture',
  Agent: 'agent',
  Knowledge: 'knowledge',
  Meeting: 'meeting',
} as const;
export type WorkbenchNoteSource = (typeof WorkbenchNoteSource)[keyof typeof WorkbenchNoteSource];
export const workbenchNoteSourceSchema = z.enum(WorkbenchNoteSource);

export const WorkbenchTemplateKind = {
  Daily: 'daily',
  Weekly: 'weekly',
} as const;
export type WorkbenchTemplateKind = (typeof WorkbenchTemplateKind)[keyof typeof WorkbenchTemplateKind];
export const workbenchTemplateKindSchema = z.enum(WorkbenchTemplateKind);

export const WorkbenchActivityKind = {
  Task: 'task',
  Commit: 'commit',
  Review: 'review',
  Knowledge: 'knowledge',
  Chat: 'chat',
  Deck: 'deck',
  Todo: 'todo',
  Journal: 'journal',
  Note: 'note',
} as const;
export type WorkbenchActivityKind = (typeof WorkbenchActivityKind)[keyof typeof WorkbenchActivityKind];
export const workbenchActivityKindSchema = z.enum(WorkbenchActivityKind);
