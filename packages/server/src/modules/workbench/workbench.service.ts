import { randomUUID } from 'node:crypto';
import {
  AppError,
  BUILTIN_WORKBENCH_TEMPLATES,
  ErrorCode,
  type SaveWorkbenchJournal,
  type SaveWorkbenchNote,
  ServerEventType,
  transition,
  type UpdateWorkbenchReport,
  type WorkbenchActivityResponse,
  type WorkbenchDayResponse,
  type WorkbenchEvidenceItemDTO,
  type WorkbenchExportFileDTO,
  type WorkbenchExportMarkdownResponse,
  type WorkbenchJournalDTO,
  type WorkbenchNoteDTO,
  WorkbenchNoteSource,
  type WorkbenchReportDTO,
  WorkbenchReportEvent,
  WorkbenchReportKind,
  WorkbenchReportStatus,
  WorkbenchReportTrigger,
  type WorkbenchSearchResponse,
  type WorkbenchTemplateDTO,
  type WorkbenchTemplateKind,
  type WorkbenchTodoDTO,
  WorkbenchTodoEvent,
  WorkbenchTodoPriority,
  WorkbenchTodoStatus,
  workbenchReportMachine,
  workbenchTodoMachine,
} from '@aw/shared';
import type { Clock } from '../../core/clock.ts';
import type { Db } from '../../core/db/database.ts';
import type { UnitOfWork } from '../../core/db/unit-of-work.ts';
import type { Logger } from '../../core/logger.ts';
import type { ProjectsService } from '../projects/index.ts';
import type { SettingsService } from '../settings/index.ts';
import { createWorkbenchActivity } from './workbench.activity.ts';
import { assertValidPeriod, formatDateInTz, shiftDate, weekRangeOf } from './workbench.date.ts';
import { buildExportFiles, writeExportFiles } from './workbench.export.ts';
import { createWorkbenchRepo } from './workbench.repo.ts';
import { buildReportDraft } from './workbench.report-builder.ts';

export type WorkbenchAiReportInput = {
  kind: WorkbenchTemplateKind;
  periodStart: string;
  periodEnd: string;
  template: WorkbenchTemplateDTO;
  baseline: {
    title: string;
    content: string;
    evidence: WorkbenchEvidenceItemDTO[];
    tomorrowSuggestions: string[];
  };
  activity: WorkbenchActivityResponse;
  todos: WorkbenchTodoDTO[];
  journals: WorkbenchJournalDTO[];
  trigger: WorkbenchReportTrigger;
};

export type WorkbenchAiReportRunner = (input: WorkbenchAiReportInput) => Promise<{
  title?: string;
  content: string;
  tomorrowSuggestions?: string[];
  sourceConversationId?: string | null;
} | null>;

export type WorkbenchServiceDeps = {
  db: Db;
  unit: UnitOfWork;
  clock: Clock;
  log: Logger;
  timeZone: string;
  projects: ProjectsService;
  settings: SettingsService;
  aiRunner?: WorkbenchAiReportRunner;
};

function todoEventForStatus(from: WorkbenchTodoStatus, to: WorkbenchTodoStatus): WorkbenchTodoEvent | null {
  if (from === to) return null;
  if (to === WorkbenchTodoStatus.Doing) return WorkbenchTodoEvent.Start;
  if (to === WorkbenchTodoStatus.Done) return WorkbenchTodoEvent.Complete;
  if (to === WorkbenchTodoStatus.Snoozed) return WorkbenchTodoEvent.Snooze;
  if (from === WorkbenchTodoStatus.Doing) return WorkbenchTodoEvent.Pause;
  return WorkbenchTodoEvent.Reopen;
}

export function createWorkbenchService(deps: WorkbenchServiceDeps) {
  const repo = createWorkbenchRepo(deps.db);
  const aggregateActivity = createWorkbenchActivity({
    db: deps.db,
    repo,
    projects: deps.projects,
    settings: deps.settings,
    timeZone: deps.timeZone,
    log: deps.log,
  });
  let aiRunner: WorkbenchAiReportRunner | null = deps.aiRunner ?? null;

  const publishUpdated = (
    scope: 'journal' | 'todo' | 'note' | 'report' | 'template',
    extra?: { date?: string; id?: string },
  ) => {
    deps.unit.publish({ type: ServerEventType.WorkbenchUpdated, data: { scope, ...extra } });
  };

  function defaultTemplateSettingKey(kind: WorkbenchTemplateKind) {
    return kind === 'daily' ? 'workbench.defaultDailyTemplateId' : 'workbench.defaultWeeklyTemplateId';
  }

  function listTemplates(kind?: WorkbenchTemplateKind): WorkbenchTemplateDTO[] {
    const custom = repo.listTemplates(kind);
    const defaultDailyId = deps.settings.get('workbench.defaultDailyTemplateId');
    const defaultWeeklyId = deps.settings.get('workbench.defaultWeeklyTemplateId');

    const builtins: WorkbenchTemplateDTO[] = BUILTIN_WORKBENCH_TEMPLATES.filter((t) => !kind || t.kind === kind).map(
      (t) => ({
        id: t.id,
        name: t.name,
        kind: t.kind,
        sections: [...t.sections],
        prompt: t.prompt,
        builtin: true,
        isDefault: (t.kind === 'daily' ? defaultDailyId : defaultWeeklyId) === t.id,
        createdAt: null,
        updatedAt: null,
      }),
    );

    const customs: WorkbenchTemplateDTO[] = custom.map((t) => ({
      id: t.id,
      name: t.name,
      kind: t.kind,
      sections: t.sections,
      prompt: t.prompt,
      builtin: false,
      isDefault: t.isDefault || (t.kind === 'daily' ? defaultDailyId : defaultWeeklyId) === t.id,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
    }));

    return [...builtins, ...customs];
  }

  function getTemplate(id: string): WorkbenchTemplateDTO {
    const found = listTemplates().find((t) => t.id === id);
    if (!found) throw new AppError(ErrorCode.WorkbenchTemplateNotFound, 'Report template not found', { id });
    return found;
  }

  function resolveDefaultTemplate(kind: WorkbenchTemplateKind): WorkbenchTemplateDTO {
    const list = listTemplates(kind);
    const chosen = list.find((t) => t.isDefault) ?? list[0];
    if (!chosen) {
      throw new AppError(ErrorCode.WorkbenchTemplateNotFound, 'No report template available for kind', { kind });
    }
    return chosen;
  }

  function getJournal(date: string): WorkbenchJournalDTO {
    return repo.getJournal(date) ?? { date, content: '', excludedActivityKeys: [], updatedAt: 0 };
  }

  function getReport(id: string): WorkbenchReportDTO {
    const row = repo.getReport(id);
    if (!row) throw new AppError(ErrorCode.WorkbenchReportNotFound, 'Report not found', { id });
    return row;
  }

  function assertEditableReport(id: string): WorkbenchReportDTO {
    const row = getReport(id);
    if (row.status === WorkbenchReportStatus.Finalized) {
      throw new AppError(ErrorCode.WorkbenchReportFinalized, 'Finalized report cannot be overwritten', { id });
    }
    return row;
  }

  // 同一毫秒的两次写入也必须能用原有时间戳区分先后。
  const nextUpdate = (row: { updatedAt: number }) => Math.max(deps.clock.now(), row.updatedAt + 1);

  function assertVersion(row: { updatedAt: number }, updatedAt: number | undefined) {
    if (updatedAt !== row.updatedAt) throw new AppError(ErrorCode.WorkbenchEditConflict, 'This record has changed');
  }

  function writeJournal(date: string, change: (row: WorkbenchJournalDTO) => void): WorkbenchJournalDTO {
    return deps.unit.transact(() => {
      const row = getJournal(date);
      change(row);
      const saved = repo.upsertJournal(date, row.content, row.excludedActivityKeys, nextUpdate(row));
      publishUpdated('journal', { date });
      return saved;
    });
  }

  const service = {
    setAiRunner(runner: WorkbenchAiReportRunner | null) {
      aiRunner = runner;
    },

    todayDate(): string {
      return formatDateInTz(deps.clock.now(), deps.timeZone);
    },

    getJournal,

    saveJournal(input: SaveWorkbenchJournal): WorkbenchJournalDTO {
      return writeJournal(input.date, (row) => {
        if (input.activity) {
          const keys = new Set(row.excludedActivityKeys);
          if (input.activity.excluded) keys.add(input.activity.key);
          else keys.delete(input.activity.key);
          row.excludedActivityKeys = [...keys];
        } else if (input.content !== undefined) {
          assertVersion(row, input.updatedAt);
          row.content = input.content;
        }
      });
    },

    appendJournal(input: { date: string; content: string; heading?: string | undefined }): WorkbenchJournalDTO {
      return writeJournal(input.date, (row) => {
        const block = input.heading ? `### ${input.heading}\n${input.content}` : input.content;
        row.content = row.content.trim() ? `${row.content.trimEnd()}\n\n${block}` : block;
      });
    },

    listTodos(
      filter: {
        date?: string | undefined;
        from?: string | undefined;
        to?: string | undefined;
        projectId?: string | undefined;
        status?: string | undefined;
      } = {},
    ): WorkbenchTodoDTO[] {
      return repo.listTodos(filter);
    },

    upsertTodo(input: {
      id?: string | undefined;
      date?: string | undefined;
      title?: string | undefined;
      note?: string | undefined;
      status?: WorkbenchTodoStatus | undefined;
      priority?: WorkbenchTodoPriority | undefined;
      projectId?: string | null | undefined;
      linkedTaskId?: string | null | undefined;
      linkedConversationId?: string | null | undefined;
      sourceLabel?: string | null | undefined;
    }): WorkbenchTodoDTO {
      const now = deps.clock.now();
      return deps.unit.transact(() => {
        if (!input.id) {
          if (!input.title) throw new AppError(ErrorCode.ValidationFailed, 'Todo title is required when creating');
          const status = input.status ?? WorkbenchTodoStatus.Todo;
          const row = repo.insertTodo({
            id: randomUUID(),
            date: input.date ?? service.todayDate(),
            title: input.title,
            note: input.note ?? '',
            status,
            priority: input.priority ?? WorkbenchTodoPriority.Normal,
            projectId: input.projectId ?? null,
            linkedTaskId: input.linkedTaskId ?? null,
            linkedConversationId: input.linkedConversationId ?? null,
            sourceLabel: input.sourceLabel ?? null,
            completedAt: status === WorkbenchTodoStatus.Done ? now : null,
            createdAt: now,
            updatedAt: now,
          });
          publishUpdated('todo', { date: row.date, id: row.id });
          return row;
        }
        const current = repo.getTodo(input.id);
        if (!current) throw new AppError(ErrorCode.WorkbenchTodoNotFound, 'Todo not found', { id: input.id });

        let nextStatus = current.status;
        let completedAt = current.completedAt;
        if (input.status !== undefined && input.status !== current.status) {
          const event = todoEventForStatus(current.status, input.status);
          if (event !== null) {
            nextStatus = transition(workbenchTodoMachine, current.status, event);
          }
          completedAt = nextStatus === WorkbenchTodoStatus.Done ? now : null;
        }

        const updated = repo.updateTodo(current.id, {
          ...(input.date === undefined ? {} : { date: input.date }),
          ...(input.title === undefined ? {} : { title: input.title }),
          ...(input.note === undefined ? {} : { note: input.note }),
          ...(input.priority === undefined ? {} : { priority: input.priority }),
          ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
          ...(input.linkedTaskId === undefined ? {} : { linkedTaskId: input.linkedTaskId }),
          ...(input.linkedConversationId === undefined ? {} : { linkedConversationId: input.linkedConversationId }),
          ...(input.sourceLabel === undefined ? {} : { sourceLabel: input.sourceLabel }),
          status: nextStatus,
          completedAt,
          updatedAt: now,
        });
        publishUpdated('todo', { date: updated.date, id: updated.id });
        return updated;
      });
    },

    carryOverTodos(input: { ids: string[]; targetDate: string }): WorkbenchTodoDTO[] {
      const now = deps.clock.now();
      return deps.unit.transact(() => {
        const result: WorkbenchTodoDTO[] = [];
        for (const id of input.ids) {
          const current = repo.getTodo(id);
          if (!current) throw new AppError(ErrorCode.WorkbenchTodoNotFound, 'Todo not found', { id });
          const updated = repo.updateTodo(id, {
            date: input.targetDate,
            status: current.status === WorkbenchTodoStatus.Done ? WorkbenchTodoStatus.Done : WorkbenchTodoStatus.Todo,
            sourceLabel: current.sourceLabel ?? '昨日顺延',
            updatedAt: now,
          });
          result.push(updated);
        }
        publishUpdated('todo', { date: input.targetDate });
        return result;
      });
    },

    deleteTodo(id: string): void {
      deps.unit.transact(() => {
        if (!repo.deleteTodo(id)) throw new AppError(ErrorCode.WorkbenchTodoNotFound, 'Todo not found', { id });
        publishUpdated('todo', { id });
      });
    },

    listNotes(
      filter: { projectId?: string | undefined; tag?: string | undefined; pinnedOnly?: boolean | undefined } = {},
    ): WorkbenchNoteDTO[] {
      return repo.listNotes(filter);
    },

    saveNote(input: SaveWorkbenchNote): WorkbenchNoteDTO {
      const now = deps.clock.now();
      return deps.unit.transact(() => {
        if (!input.id) {
          const row = repo.insertNote({
            id: randomUUID(),
            title: input.title,
            content: input.content,
            tags: input.tags ?? [],
            projectId: input.projectId ?? null,
            pinned: input.pinned ?? false,
            sourceType: input.sourceType ?? WorkbenchNoteSource.Manual,
            sourceId: input.sourceId ?? null,
            createdAt: now,
            updatedAt: now,
          });
          publishUpdated('note', { id: row.id });
          return row;
        }
        const current = repo.getNote(input.id);
        if (!current) throw new AppError(ErrorCode.WorkbenchNoteNotFound, 'Note not found', { id: input.id });
        if (!input.append) assertVersion(current, input.updatedAt);
        const updated = repo.updateNote(current.id, {
          ...(input.append
            ? {
                content: current.content.trim()
                  ? `${current.content.trimEnd()}\n\n${input.content.trim()}`
                  : input.content,
              }
            : {
                title: input.title,
                content: input.content,
                ...(input.tags === undefined ? {} : { tags: input.tags }),
                ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
                ...(input.pinned === undefined ? {} : { pinned: input.pinned }),
              }),
          updatedAt: nextUpdate(current),
        });
        publishUpdated('note', { id: updated.id });
        return updated;
      });
    },

    deleteNote(id: string): void {
      deps.unit.transact(() => {
        if (!repo.deleteNote(id)) throw new AppError(ErrorCode.WorkbenchNoteNotFound, 'Note not found', { id });
        publishUpdated('note', { id });
      });
    },

    listTemplates,
    getTemplate,

    upsertTemplate(input: {
      id?: string | undefined;
      name?: string | undefined;
      kind?: WorkbenchTemplateKind | undefined;
      sections?: string[] | undefined;
      prompt?: string | undefined;
      isDefault?: boolean | undefined;
    }): WorkbenchTemplateDTO {
      const now = deps.clock.now();
      let defaultToSet: { kind: WorkbenchTemplateKind; id: string } | null = null;
      let targetId: string;

      if (input.id) {
        const builtin = BUILTIN_WORKBENCH_TEMPLATES.find((t) => t.id === input.id);
        if (builtin) {
          // Only toggling default on a built-in template is allowed; edits are rejected.
          const hasContentEdit =
            input.name !== undefined ||
            input.kind !== undefined ||
            input.sections !== undefined ||
            input.prompt !== undefined;
          if (hasContentEdit) {
            throw new AppError(
              ErrorCode.WorkbenchTemplateBuiltinReadonly,
              'Built-in template is read-only; duplicate it as a custom template to edit',
              { id: input.id },
            );
          }
          if (input.isDefault) {
            deps.unit.transact(() => {
              repo.clearDefaultTemplates(builtin.kind);
              publishUpdated('template', { id: builtin.id });
            });
            deps.settings.update({ [defaultTemplateSettingKey(builtin.kind)]: builtin.id });
          }
          return getTemplate(builtin.id);
        }

        const requestedId = input.id;
        targetId = deps.unit.transact(() => {
          const existing = repo.getTemplate(requestedId);
          if (!existing)
            throw new AppError(ErrorCode.WorkbenchTemplateNotFound, 'Template not found', { id: requestedId });
          const nextKind = input.kind ?? existing.kind;
          if (input.isDefault) {
            repo.clearDefaultTemplates(nextKind);
            defaultToSet = { kind: nextKind, id: existing.id };
          }
          repo.updateTemplate(existing.id, {
            ...(input.name === undefined ? {} : { name: input.name }),
            ...(input.kind === undefined ? {} : { kind: input.kind }),
            ...(input.sections === undefined ? {} : { sections: input.sections }),
            ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
            ...(input.isDefault === undefined ? {} : { isDefault: input.isDefault }),
            updatedAt: now,
          });
          publishUpdated('template', { id: existing.id });
          return existing.id;
        });
      } else {
        if (!input.name || !input.kind || !input.sections?.length) {
          throw new AppError(ErrorCode.ValidationFailed, 'name, kind, and sections are required for a new template');
        }
        const id = randomUUID();
        const kind = input.kind;
        const name = input.name;
        const sections = input.sections;
        targetId = deps.unit.transact(() => {
          if (input.isDefault) {
            repo.clearDefaultTemplates(kind);
            defaultToSet = { kind, id };
          }
          repo.insertTemplate({
            id,
            name,
            kind,
            sections,
            prompt: input.prompt ?? '',
            isDefault: Boolean(input.isDefault),
            createdAt: now,
            updatedAt: now,
          });
          publishUpdated('template', { id });
          return id;
        });
      }

      if (defaultToSet !== null) {
        const chosen = defaultToSet as { kind: WorkbenchTemplateKind; id: string };
        deps.settings.update({ [defaultTemplateSettingKey(chosen.kind)]: chosen.id });
      }
      return getTemplate(targetId);
    },

    deleteTemplate(id: string): void {
      if (BUILTIN_WORKBENCH_TEMPLATES.some((t) => t.id === id)) {
        throw new AppError(ErrorCode.WorkbenchTemplateBuiltinReadonly, 'Built-in template cannot be deleted', { id });
      }
      const deletedKind = deps.unit.transact(() => {
        const existing = repo.getTemplate(id);
        if (!existing) throw new AppError(ErrorCode.WorkbenchTemplateNotFound, 'Template not found', { id });
        repo.deleteTemplate(id);
        publishUpdated('template', { id });
        return existing.kind;
      });
      const key = defaultTemplateSettingKey(deletedKind);
      const scheduleKey = deletedKind === 'weekly' ? 'workbench.scheduleWeekly' : 'workbench.scheduleDaily';
      const fallback = BUILTIN_WORKBENCH_TEMPLATES.find((t) => t.kind === deletedKind);
      if (fallback) {
        const patch: Record<string, unknown> = {};
        if (deps.settings.get(key) === id) patch[key] = fallback.id;
        const scheduleCfg = deps.settings.get(scheduleKey);
        if (scheduleCfg.templateId === id) {
          patch[scheduleKey] = { ...scheduleCfg, templateId: fallback.id };
        }
        if (Object.keys(patch).length > 0) deps.settings.update(patch);
      }
    },

    listReports(
      filter: { kind?: string | undefined; status?: string | undefined; limit?: number | undefined } = {},
    ): WorkbenchReportDTO[] {
      return repo.listReports(filter);
    },

    findReportByPeriod(kind: WorkbenchReportKind, periodStart: string, periodEnd: string): WorkbenchReportDTO | null {
      return repo.findReportByPeriod(kind, periodStart, periodEnd);
    },

    listJournalsInRange(from: string, to: string): WorkbenchJournalDTO[] {
      assertValidPeriod(from, to);
      return repo.listJournalsInRange(from, to);
    },

    getReport,

    saveReportDraft(
      input: {
        id?: string | undefined;
        kind: WorkbenchReportKind;
        periodStart: string;
        periodEnd: string;
        title: string;
        templateId: string;
        content: string;
        evidence?: WorkbenchEvidenceItemDTO[] | undefined;
        tomorrowSuggestions?: string[] | undefined;
        sourceConversationId?: string | null | undefined;
        trigger?: WorkbenchReportTrigger | undefined;
      },
      updatedAt?: number,
    ): WorkbenchReportDTO {
      assertValidPeriod(input.periodStart, input.periodEnd);
      const tpl = getTemplate(input.templateId);
      const now = deps.clock.now();
      return deps.unit.transact(() => {
        let saved: WorkbenchReportDTO;
        if (input.id) {
          const current = assertEditableReport(input.id);
          if (current.manuallyEdited || updatedAt !== undefined) assertVersion(current, updatedAt);
          saved = repo.updateReport(input.id, {
            kind: input.kind,
            periodStart: input.periodStart,
            periodEnd: input.periodEnd,
            title: input.title,
            templateId: tpl.id,
            templateName: tpl.name,
            content: input.content,
            evidence: input.evidence ?? [],
            tomorrowSuggestions: input.tomorrowSuggestions ?? [],
            ...(input.sourceConversationId === undefined ? {} : { sourceConversationId: input.sourceConversationId }),
            trigger: input.trigger ?? WorkbenchReportTrigger.Agent,
            updatedAt: nextUpdate(current),
          });
        } else {
          saved = repo.insertReport({
            id: randomUUID(),
            kind: input.kind,
            periodStart: input.periodStart,
            periodEnd: input.periodEnd,
            title: input.title,
            templateId: tpl.id,
            templateName: tpl.name,
            status: WorkbenchReportStatus.Draft,
            manuallyEdited: false,
            content: input.content,
            evidence: input.evidence ?? [],
            tomorrowSuggestions: input.tomorrowSuggestions ?? [],
            sourceConversationId: input.sourceConversationId ?? null,
            trigger: input.trigger ?? WorkbenchReportTrigger.Agent,
            createdAt: now,
            updatedAt: now,
          });
        }
        publishUpdated('report', { id: saved.id });
        deps.unit.publish({
          type: ServerEventType.WorkbenchReportDrafted,
          data: { reportId: saved.id, kind: saved.kind, trigger: saved.trigger },
        });
        return saved;
      });
    },

    updateReport({ id, updatedAt, ...patch }: UpdateWorkbenchReport): WorkbenchReportDTO {
      return deps.unit.transact(() => {
        const current = assertEditableReport(id);
        assertVersion(current, updatedAt);
        const updated = repo.updateReport(id, {
          ...(patch.title === undefined ? {} : { title: patch.title }),
          ...(patch.content === undefined ? {} : { content: patch.content }),
          ...(patch.tomorrowSuggestions === undefined ? {} : { tomorrowSuggestions: patch.tomorrowSuggestions }),
          manuallyEdited: current.manuallyEdited || patch.title !== undefined || patch.content !== undefined,
          updatedAt: nextUpdate(current),
        });
        publishUpdated('report', { id });
        return updated;
      });
    },

    finalizeReport(id: string, updatedAt?: number): WorkbenchReportDTO {
      return deps.unit.transact(() => {
        const current = getReport(id);
        if (updatedAt !== undefined) assertVersion(current, updatedAt);
        const next = transition(workbenchReportMachine, current.status, WorkbenchReportEvent.Finalize);
        const updated = repo.updateReport(id, { status: next, updatedAt: nextUpdate(current) });
        publishUpdated('report', { id });
        return updated;
      });
    },

    reopenReport(id: string): WorkbenchReportDTO {
      return deps.unit.transact(() => {
        const current = getReport(id);
        const next = transition(workbenchReportMachine, current.status, WorkbenchReportEvent.Reopen);
        const updated = repo.updateReport(id, { status: next, updatedAt: nextUpdate(current) });
        publishUpdated('report', { id });
        return updated;
      });
    },

    deleteReport(id: string): void {
      deps.unit.transact(() => {
        if (!repo.deleteReport(id)) throw new AppError(ErrorCode.WorkbenchReportNotFound, 'Report not found', { id });
        publishUpdated('report', { id });
      });
    },

    getActivity(input: {
      from: string;
      to: string;
      projectIds?: string[];
      includeExcluded?: boolean;
    }): Promise<WorkbenchActivityResponse> {
      assertValidPeriod(input.from, input.to);
      return aggregateActivity(input);
    },

    async getDay(date: string): Promise<WorkbenchDayResponse> {
      assertValidPeriod(date, date);
      const yesterday = shiftDate(date, -1);
      const week = weekRangeOf(date);
      const journal = getJournal(date);
      const todos = repo.listTodos({ date });
      const yesterdayUnfinished = repo
        .listTodos({ date: yesterday })
        .filter((t) => t.status !== WorkbenchTodoStatus.Done);
      const activity = await aggregateActivity({ from: date, to: date, includeExcluded: true });
      const latestDailyReport = repo.findReportByPeriod(WorkbenchReportKind.Daily, date, date);
      const latestWeeklyReport = repo.findReportByPeriod(WorkbenchReportKind.Weekly, week.from, week.to);
      return { date, journal, todos, yesterdayUnfinished, activity, latestDailyReport, latestWeeklyReport };
    },

    async generateReport(
      input: {
        kind: WorkbenchTemplateKind;
        periodStart: string;
        periodEnd: string;
        templateId?: string | undefined;
        reportId?: string | undefined;
        updatedAt?: number | undefined;
        projectIds?: string[] | undefined;
        useAi?: boolean | undefined;
      },
      trigger: WorkbenchReportTrigger = WorkbenchReportTrigger.Manual,
    ): Promise<WorkbenchReportDTO> {
      assertValidPeriod(input.periodStart, input.periodEnd);
      const existing = input.reportId ? assertEditableReport(input.reportId) : undefined;
      if (existing) {
        if (existing.manuallyEdited || input.updatedAt !== undefined) assertVersion(existing, input.updatedAt);
        if (existing.periodStart !== input.periodStart || existing.periodEnd !== input.periodEnd) {
          throw new AppError(ErrorCode.ValidationFailed, 'Cannot regenerate a report with a different period', {
            id: input.reportId,
            expectedPeriodStart: existing.periodStart,
            expectedPeriodEnd: existing.periodEnd,
          });
        }
      }

      const template = input.templateId ? getTemplate(input.templateId) : resolveDefaultTemplate(input.kind);
      const activity = await aggregateActivity({
        from: input.periodStart,
        to: input.periodEnd,
        ...(input.projectIds ? { projectIds: input.projectIds } : {}),
        includeExcluded: false,
      });
      const journals = repo.listJournalsInRange(input.periodStart, input.periodEnd);
      const excludedKeys = new Set(journals.flatMap((j) => j.excludedActivityKeys));
      const projectFilter = input.projectIds && input.projectIds.length > 0 ? new Set(input.projectIds) : null;
      const todos = repo.listTodos({ from: input.periodStart, to: input.periodEnd }).filter((t) => {
        if (t.status === WorkbenchTodoStatus.Done && excludedKeys.has(`todo:${t.id}`)) return false;
        if (projectFilter && (!t.projectId || !projectFilter.has(t.projectId))) return false;
        return true;
      });
      const baseline = buildReportDraft({
        kind: input.kind,
        periodStart: input.periodStart,
        periodEnd: input.periodEnd,
        template,
        activity: activity.items,
        todos,
        journals,
      });

      let title = baseline.title;
      let content = baseline.content;
      let tomorrowSuggestions = baseline.tomorrowSuggestions;
      let sourceConversationId: string | null = null;

      if (input.useAi !== false && aiRunner !== null) {
        try {
          const ai = await aiRunner({
            kind: input.kind,
            periodStart: input.periodStart,
            periodEnd: input.periodEnd,
            template,
            baseline,
            activity,
            todos,
            journals,
            trigger,
          });
          if (ai?.content.trim()) {
            content = ai.content.trim();
            if (ai.title?.trim()) title = ai.title.trim();
            if (ai.tomorrowSuggestions) tomorrowSuggestions = ai.tomorrowSuggestions;
            sourceConversationId = ai.sourceConversationId ?? null;
          }
        } catch (err) {
          deps.log.warn({ err }, 'workbench AI report refinement fell back to deterministic draft');
        }
      }

      return service.saveReportDraft(
        {
          ...(input.reportId ? { id: input.reportId } : {}),
          kind: input.kind === 'daily' ? WorkbenchReportKind.Daily : WorkbenchReportKind.Weekly,
          periodStart: input.periodStart,
          periodEnd: input.periodEnd,
          title,
          templateId: template.id,
          content,
          evidence: baseline.evidence,
          tomorrowSuggestions,
          sourceConversationId,
          trigger,
        },
        existing?.updatedAt,
      );
    },

    search(q: string, limit?: number): WorkbenchSearchResponse {
      return repo.search(q, limit);
    },

    previewExport(): { files: WorkbenchExportFileDTO[]; truncated: boolean } {
      return buildExportFiles(repo);
    },

    exportMarkdown(targetDir: string, overwrite = false): WorkbenchExportMarkdownResponse {
      return writeExportFiles(repo, targetDir, overwrite);
    },
  };

  return service;
}

export type WorkbenchService = ReturnType<typeof createWorkbenchService>;
