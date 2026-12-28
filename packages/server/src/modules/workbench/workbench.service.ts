import { randomUUID } from 'node:crypto';
import {
  AppError,
  type ArrangeWorkbenchTomorrow,
  BUILTIN_WORKBENCH_TEMPLATES,
  ErrorCode,
  type GenerateWorkbenchReport,
  type SaveWorkbenchJournal,
  type SaveWorkbenchNote,
  type SaveWorkbenchReportDraft,
  ServerEventType,
  transition,
  type UpdateWorkbenchReport,
  type WorkbenchActivityResponse,
  type WorkbenchDayResponse,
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
  workbenchTodoTitleSchema,
} from '@aw/shared';
import type { Clock } from '../../core/clock.ts';
import type { Db } from '../../core/db/database.ts';
import type { UnitOfWork } from '../../core/db/unit-of-work.ts';
import type { Logger } from '../../core/logger.ts';
import type { ProjectsService } from '../projects/index.ts';
import type { SettingsService } from '../settings/index.ts';
import { createWorkbenchActivity } from './workbench.activity.ts';
import type { createWorkbenchAiRunner } from './workbench.ai-runner.ts';
import { assertValidPeriod, formatDateInTz, shiftDate, weekRangeOf } from './workbench.date.ts';
import { buildExportFiles, writeExportFiles } from './workbench.export.ts';
import { createWorkbenchRepo } from './workbench.repo.ts';
import {
  canSchedule,
  checkManualSuggestions,
  checkPeriod,
  checkTarget,
  confirmedReport,
  hasFacts,
  hasNewEvidence,
  prepareAssistantDraft,
  prepareReport,
  type ReportEvidence,
  type ReportWrite,
  reportFacts,
} from './workbench.report-evidence.ts';

export type WorkbenchServiceDeps = {
  db: Db;
  unit: UnitOfWork;
  clock: Clock;
  log: Logger;
  timeZone: string;
  projects: ProjectsService;
  settings: SettingsService;
  aiRunner: ReturnType<typeof createWorkbenchAiRunner>;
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

  // 工作台记录与取证共用毫秒时间。区分同一毫秒内的先后，重启后继续沿用已保存的时间。
  let evidenceTime: number | undefined;
  function factTime(event: 'write' | 'collect') {
    const last = evidenceTime ?? repo.latestEvidenceTime();
    evidenceTime = Math.max(deps.clock.now(), event === 'write' ? last + 1 : last);
    return evidenceTime;
  }

  function assertVersion(row: { updatedAt: number }, updatedAt: number | undefined) {
    if (updatedAt !== row.updatedAt) throw new AppError(ErrorCode.WorkbenchEditConflict, 'This record has changed');
  }

  function writeJournal(date: string, change: (row: WorkbenchJournalDTO) => void): WorkbenchJournalDTO {
    return deps.unit.transact(() => {
      const row = getJournal(date);
      change(row);
      const saved = repo.upsertJournal(date, row.content, row.excludedActivityKeys, factTime('write'));
      publishUpdated('journal', { date });
      return saved;
    });
  }

  function reportTemplate(kind: WorkbenchReportKind, templateId?: string) {
    const template = templateId
      ? getTemplate(templateId)
      : resolveDefaultTemplate(kind === 'weekly' ? 'weekly' : 'daily');
    if (kind !== 'custom' && kind !== template.kind)
      throw new AppError(ErrorCode.ValidationFailed, 'Report template does not match its type');
    return template;
  }

  function onlyReport(matches: WorkbenchReportDTO[]) {
    return matches.length === 1 ? (matches[0] ?? null) : null;
  }

  async function collect(
    input: GenerateWorkbenchReport,
    trigger: WorkbenchReportTrigger,
  ): Promise<ReportEvidence | null> {
    const { kind, periodStart, periodEnd, reportId, updatedAt } = input;
    checkPeriod(input);
    const scheduled = trigger === WorkbenchReportTrigger.Schedule;
    const matches = reportId ? [getReport(reportId)] : repo.reportsByPeriod(kind, periodStart, periodEnd);
    if (matches.length > 1) {
      if (scheduled) return null;
      throw new AppError(ErrorCode.WorkbenchReportAmbiguous, 'Select the report to update', {
        reportIds: matches.map((item) => item.id),
      });
    }
    const current = matches[0] ?? null;
    if (current) {
      if (scheduled && !canSchedule(current)) return null;
      checkTarget(input, current);
      if (current.status === WorkbenchReportStatus.Finalized)
        throw new AppError(ErrorCode.WorkbenchReportFinalized, 'Reopen the report before editing');
      if (trigger === WorkbenchReportTrigger.Manual && (current.manuallyEdited || updatedAt !== undefined)) {
        if (!reportId)
          throw new AppError(ErrorCode.WorkbenchEditConflict, 'Confirm the existing report before replacing it', {
            id: current.id,
          });
        assertVersion(current, updatedAt);
      }
    }
    const template = reportTemplate(kind, input.templateId);
    const report = reportFacts(repo, input, template, current, factTime('collect'));
    const activity = await aggregateActivity({
      from: periodStart,
      to: periodEnd,
      projectIds: report.projectIds,
      includeExcluded: false,
    });
    const evidence = { ...activity, report };
    if (!hasFacts(evidence)) {
      if (scheduled) return null;
      throw new AppError(ErrorCode.WorkbenchReportEmpty, 'No work records in this period');
    }
    if (scheduled && current && !hasNewEvidence(current, activity, report.todos, report.journals)) return null;
    return evidence;
  }

  function writeDraft(
    write: ReportWrite,
    trigger: WorkbenchReportTrigger,
    sourceConversationId: string | null,
  ): WorkbenchReportDTO {
    return deps.unit.transact(() => {
      const { id, updatedAt, ...data } = write;
      let saved: WorkbenchReportDTO;
      if (id) {
        const current = assertEditableReport(id);
        checkTarget(write, current);
        assertVersion(current, updatedAt);
        if (
          trigger === WorkbenchReportTrigger.Schedule &&
          (!canSchedule(current) ||
            onlyReport(repo.reportsByPeriod(data.kind, data.periodStart, data.periodEnd))?.id !== id)
        )
          throw new AppError(ErrorCode.WorkbenchEditConflict, 'The report is now protected');
        saved = repo.updateReport(id, {
          ...data,
          trigger,
          // 触发方式只描述本次操作。重整日报时沿用原请求的来源，除非另一个主会话接手。
          sourceConversationId:
            sourceConversationId ?? (current.kind === WorkbenchReportKind.Daily ? current.sourceConversationId : null),
          manuallyEdited: current.manuallyEdited || data.manuallyEdited,
          updatedAt: nextUpdate(current),
        });
      } else {
        // 主动新写的手稿可以同名同日，生成中的首份稿必须仍无当期目标。
        if (!data.manuallyEdited && repo.reportsByPeriod(data.kind, data.periodStart, data.periodEnd).length)
          throw new AppError(ErrorCode.WorkbenchEditConflict, 'A report has been created during generation');
        const now = data.manuallyEdited ? factTime('write') : deps.clock.now();
        saved = repo.insertReport({
          ...data,
          id: randomUUID(),
          status: WorkbenchReportStatus.Draft,
          trigger,
          sourceConversationId,
          createdAt: now,
          updatedAt: now,
        });
      }
      publishUpdated('report', { id: saved.id });
      deps.unit.publish({
        type: ServerEventType.WorkbenchReportDrafted,
        data: {
          reportId: saved.id,
          kind: saved.kind,
          trigger,
          periodStart: saved.periodStart,
          periodEnd: saved.periodEnd,
        },
      });
      return saved;
    });
  }

  async function generate(evidence: ReportEvidence, trigger: WorkbenchReportTrigger) {
    const output = await deps.aiRunner(evidence, trigger);
    return writeDraft(prepareReport(evidence, output), trigger, null);
  }

  const service = {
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

    getTodo: repo.getTodo,
    getNote: repo.getNote,

    listTodos(
      filter: {
        ids?: string[] | undefined;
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
      return deps.unit.transact(() => {
        const now = factTime('write');
        if (!input.id) {
          const title = workbenchTodoTitleSchema.safeParse(input.title);
          if (!title.success) throw new AppError(ErrorCode.ValidationFailed, 'Invalid todo title', { field: 'title' });
          const status = input.status ?? WorkbenchTodoStatus.Todo;
          const row = repo.insertTodo({
            id: randomUUID(),
            date: input.date ?? service.todayDate(),
            title: title.data,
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
      return deps.unit.transact(() => {
        const result: WorkbenchTodoDTO[] = [];
        let moved = false;
        for (const id of new Set(input.ids)) {
          const current = repo.getTodo(id);
          if (!current) throw new AppError(ErrorCode.WorkbenchTodoNotFound, 'Todo not found', { id });
          if (current.status === WorkbenchTodoStatus.Done || current.date >= input.targetDate) {
            result.push(current);
            continue;
          }
          const event = todoEventForStatus(current.status, WorkbenchTodoStatus.Todo);
          const updated = repo.updateTodo(id, {
            date: input.targetDate,
            status: event ? transition(workbenchTodoMachine, current.status, event) : current.status,
            sourceLabel: current.sourceLabel ?? '昨日顺延',
            updatedAt: factTime('write'),
          });
          moved = true;
          result.push(updated);
        }
        if (moved) publishUpdated('todo', { date: input.targetDate });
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
      filter: {
        id?: string | undefined;
        projectId?: string | undefined;
        tag?: string | undefined;
        pinnedOnly?: boolean | undefined;
      } = {},
    ): WorkbenchNoteDTO[] {
      return repo.listNotes(filter);
    },

    saveNote(input: SaveWorkbenchNote): WorkbenchNoteDTO {
      const now = factTime('write');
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
          updatedAt: now,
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

    listReports: repo.listReports,

    getReport,
    prepareAssistantDraft,

    saveAssistantReport(input: unknown, conversationId: string) {
      return writeDraft(confirmedReport(input), WorkbenchReportTrigger.Agent, conversationId);
    },

    saveReportDraft(input: SaveWorkbenchReportDraft): WorkbenchReportDTO {
      checkPeriod(input);
      const current = input.id ? assertEditableReport(input.id) : null;
      if (current) {
        checkTarget(input, current);
        assertVersion(current, input.updatedAt);
      }
      if (input.evidenceKeys || input.projectIds)
        throw new AppError(ErrorCode.ValidationFailed, 'Use workbench activity to prepare a report with references');
      checkManualSuggestions(repo, input, current, input.tomorrowSuggestions);
      const template = reportTemplate(input.kind, input.templateId ?? current?.templateId);
      return writeDraft(
        {
          ...(current && { id: current.id, updatedAt: current.updatedAt }),
          kind: input.kind,
          periodStart: input.periodStart,
          periodEnd: input.periodEnd,
          title: input.title,
          templateId: template.id,
          templateName: template.name,
          content: input.content,
          manuallyEdited: true,
          evidence: current?.evidence ?? [],
          evidenceAt: current?.evidenceAt ?? null,
          tomorrowSuggestions: input.tomorrowSuggestions ?? current?.tomorrowSuggestions ?? [],
        },
        WorkbenchReportTrigger.Manual,
        null,
      );
    },

    arrangeTomorrow({ id, updatedAt, positions }: ArrangeWorkbenchTomorrow): WorkbenchReportDTO {
      return deps.unit.transact(() => {
        const report = getReport(id);
        if (updatedAt !== report.updatedAt)
          throw new AppError(ErrorCode.WorkbenchEditConflict, 'Choose from the current suggestions', { report });
        if (report.kind !== WorkbenchReportKind.Daily)
          throw new AppError(ErrorCode.ValidationFailed, 'Only a daily report can schedule tomorrow');
        const targetDate = shiftDate(report.periodEnd, 1);
        const suggestions = [...report.tomorrowSuggestions];
        const ids: string[] = [];
        const create: { position: number; text: string }[] = [];
        for (const position of new Set(positions)) {
          const item = suggestions[position];
          if (!item) throw new AppError(ErrorCode.ValidationFailed, 'Unknown suggestion position');
          if (item.todoId) ids.push(item.todoId);
          else create.push({ position, text: item.text });
        }
        if (ids.length) service.carryOverTodos({ ids, targetDate });
        if (!create.length) return report;
        for (const { position, text } of create) {
          const todo = service.upsertTodo({ date: targetDate, title: text, sourceLabel: '日报安排' });
          suggestions[position] = { text, todoId: todo.id };
        }
        const saved = repo.updateReport(id, { tomorrowSuggestions: suggestions, updatedAt: nextUpdate(report) });
        publishUpdated('report', { id });
        return saved;
      });
    },

    updateReport({ id, updatedAt, ...patch }: UpdateWorkbenchReport): WorkbenchReportDTO {
      return deps.unit.transact(() => {
        const current = assertEditableReport(id);
        assertVersion(current, updatedAt);
        checkManualSuggestions(repo, current, current, patch.tomorrowSuggestions);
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

    async getActivity(input: {
      from: string;
      to: string;
      projectIds?: string[];
      includeExcluded?: boolean | undefined;
      reportKind?: WorkbenchTemplateKind | undefined;
      reportId?: string | undefined;
      templateId?: string | undefined;
    }): Promise<WorkbenchActivityResponse> {
      const { reportKind, reportId, templateId, from, to, projectIds, includeExcluded } = input;
      if (reportKind) {
        const result = await collect(
          { kind: reportKind, periodStart: from, periodEnd: to, reportId, templateId, projectIds },
          WorkbenchReportTrigger.Agent,
        );
        if (!result) throw new Error('Manual evidence collection cannot be skipped');
        return result;
      }
      assertValidPeriod(from, to);
      return aggregateActivity({
        from,
        to,
        ...(projectIds && { projectIds }),
        ...(includeExcluded !== undefined && { includeExcluded }),
      });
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
      const daily = repo.reportsByPeriod(WorkbenchReportKind.Daily, date, date);
      const weekly = repo.reportsByPeriod(WorkbenchReportKind.Weekly, week.from, week.to);
      // 先读取当前日、周的工作台记录，再一起等 Git。定稿和没有可靠比较起点的周稿无需扫描整周。
      const checkWeek = weekly.some(
        (item) => item.status === WorkbenchReportStatus.Draft && (item.evidenceAt !== null || item.manuallyEdited),
      );
      const weekTodos = checkWeek ? repo.listTodos(week) : [];
      const journals = checkWeek ? repo.listJournalsInRange(week.from, week.to) : [];
      const [activity, records] = await Promise.all([
        aggregateActivity({ dayView: true, from: date, to: date, includeExcluded: true }),
        checkWeek ? aggregateActivity({ dayView: true, ...week, includeExcluded: false }) : undefined,
      ]);
      // 自动写入要求唯一目标，用户已选定的每份手稿仍可分别提示。
      const changed = daily.filter((item) => hasNewEvidence(item, activity, todos, [journal]));
      if (records) changed.push(...weekly.filter((item) => hasNewEvidence(item, records, weekTodos, journals)));
      return {
        date,
        journal,
        todos,
        yesterdayUnfinished,
        activity,
        latestDailyReport: onlyReport(daily),
        latestWeeklyReport: onlyReport(weekly),
        reportsWithNewEvidence: changed.map(({ id }) => id),
      };
    },

    async generateReport(input: GenerateWorkbenchReport) {
      const data = await collect(input, WorkbenchReportTrigger.Manual);
      if (!data) throw new Error('Manual generation cannot be skipped');
      return generate(data, WorkbenchReportTrigger.Manual);
    },

    async generateScheduledReport(input: GenerateWorkbenchReport) {
      try {
        const data = await collect(input, WorkbenchReportTrigger.Schedule);
        if (data) await generate(data, WorkbenchReportTrigger.Schedule);
      } catch (error) {
        const { kind, periodStart, periodEnd } = input;
        deps.log.warn({ err: error, kind, periodStart, periodEnd }, 'workbench scheduled draft failed');
        deps.unit.publish({
          type: ServerEventType.WorkbenchReportFailed,
          data: {
            kind,
            periodStart,
            periodEnd,
            error:
              error instanceof AppError
                ? error.toInfo()
                : { code: ErrorCode.InternalError, message: 'Scheduled report generation failed' },
          },
        });
      }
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
