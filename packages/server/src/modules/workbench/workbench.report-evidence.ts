import {
  AppError,
  ErrorCode,
  type GenerateWorkbenchReport,
  type SaveWorkbenchReportDraft,
  type WorkbenchActivityResponse,
  type WorkbenchEvidenceItemDTO,
  type WorkbenchJournalDTO,
  type WorkbenchReportDTO,
  type WorkbenchReportFacts,
  type WorkbenchReportResult,
  WorkbenchReportStatus,
  type WorkbenchTemplateDTO,
  type WorkbenchTodoDTO,
  workbenchReportSchema,
} from '@aw/shared';
import { assertValidPeriod, weekRangeOf } from './workbench.date.ts';
import type { WorkbenchRepo } from './workbench.repo.ts';

export type ReportEvidence = WorkbenchActivityResponse & { report: WorkbenchReportFacts };

// 确认卡只带将要入库的正文、实际引用及原目标版本。审批等待期间不再从新记录拼装旧稿的依据。
const writeSchema = workbenchReportSchema
  .omit({ status: true, createdAt: true, sourceConversationId: true, trigger: true })
  .partial({ id: true, updatedAt: true });
export type ReportWrite = ReturnType<typeof writeSchema.parse>;

export function confirmedReport(input: unknown): ReportWrite {
  const parsed = writeSchema.safeParse(input);
  if (!parsed.success)
    throw new AppError(ErrorCode.ValidationFailed, 'Prepare this report again with current workbench activity');
  return parsed.data;
}

export function checkPeriod({
  kind,
  periodStart,
  periodEnd,
}: Pick<WorkbenchReportDTO, 'kind' | 'periodStart' | 'periodEnd'>) {
  assertValidPeriod(periodStart, periodEnd);
  const week = weekRangeOf(periodStart);
  if (
    (kind === 'daily' && periodEnd !== periodStart) ||
    (kind === 'weekly' && (periodStart !== week.from || periodEnd !== week.to))
  )
    throw new AppError(ErrorCode.WorkbenchInvalidPeriod, 'Choose one day or a Monday to Sunday week');
}

export function checkTarget(
  target: Pick<WorkbenchReportDTO, 'kind' | 'periodStart' | 'periodEnd'>,
  current: Pick<WorkbenchReportDTO, 'kind' | 'periodStart' | 'periodEnd'>,
) {
  if (
    current.kind !== target.kind ||
    current.periodStart !== target.periodStart ||
    current.periodEnd !== target.periodEnd
  )
    throw new AppError(ErrorCode.ValidationFailed, 'Report type and period must match the selected report');
}

export function canSchedule(report: WorkbenchReportDTO) {
  return report.status === WorkbenchReportStatus.Draft && !report.manuallyEdited && report.evidenceAt !== null;
}

export function hasNewEvidence(
  current: WorkbenchReportDTO,
  activity: WorkbenchActivityResponse,
  todos: WorkbenchTodoDTO[],
  journals: WorkbenchJournalDTO[],
) {
  if (current.status === WorkbenchReportStatus.Finalized) return false;
  // 无取证起点的手稿只提示创建后的进展。安排待办也会改版本，不能用它清除提醒。
  const since = current.evidenceAt ?? (current.manuallyEdited ? current.createdAt : null);
  if (since === null) return false;
  return (
    activity.items.some((item) => !item.excluded && item.at > since) ||
    eligibleTodos(todos, journals).some(
      (todo) => todo.date >= current.periodStart && todo.date <= current.periodEnd && todo.updatedAt > since,
    ) ||
    journals.some((journal) => journal.updatedAt > since)
  );
}

function eligibleTodos(todos: WorkbenchTodoDTO[], journals: WorkbenchJournalDTO[], projectIds: string[] = []) {
  const omitted = new Set(journals.flatMap((journal) => journal.excludedActivityKeys));
  const selected = new Set(projectIds);
  return todos.filter(
    (todo) =>
      !omitted.has('todo:' + todo.id) && (!selected.size || (todo.projectId !== null && selected.has(todo.projectId))),
  );
}

// 原报告已经关联的待办即使顺延到周期外，也要让模型看见它的实际 ID、日期和状态。
function reportTodos(
  repo: WorkbenchRepo,
  { periodStart, periodEnd }: Pick<WorkbenchReportDTO, 'periodStart' | 'periodEnd'>,
  current: WorkbenchReportDTO | null,
  journals: WorkbenchJournalDTO[],
  projectIds: string[] = [],
) {
  const inPeriod = repo.listTodos({ from: periodStart, to: periodEnd });
  const linked = current?.tomorrowSuggestions.flatMap((item) => (item.todoId ? [item.todoId] : [])) ?? [];
  const additional = linked.length
    ? repo.listTodos({ ids: linked }).filter((todo) => todo.date < periodStart || todo.date > periodEnd)
    : [];
  return eligibleTodos([...inPeriod, ...additional], journals, projectIds);
}

function checkSuggestionIds(
  suggestions: WorkbenchReportDTO['tomorrowSuggestions'],
  todos: WorkbenchTodoDTO[],
  code: typeof ErrorCode.WorkbenchReportInvalid | typeof ErrorCode.ValidationFailed,
) {
  const ids = new Set(todos.map((todo) => todo.id));
  for (const { todoId } of suggestions)
    if (todoId && !ids.has(todoId))
      throw new AppError(code, 'Suggestion must refer to a todo in the report evidence', { todoId });
}

export function checkManualSuggestions(
  repo: WorkbenchRepo,
  target: Pick<WorkbenchReportDTO, 'periodStart' | 'periodEnd'>,
  current: WorkbenchReportDTO | null,
  suggestions: WorkbenchReportDTO['tomorrowSuggestions'] | undefined,
) {
  if (!suggestions?.some((item) => item.todoId)) return;
  const journals = repo.listJournalsInRange(target.periodStart, target.periodEnd);
  checkSuggestionIds(suggestions, reportTodos(repo, target, current, journals), ErrorCode.ValidationFailed);
}

export function reportFacts(
  repo: WorkbenchRepo,
  input: GenerateWorkbenchReport,
  template: WorkbenchTemplateDTO,
  current: WorkbenchReportDTO | null,
  started: number,
): WorkbenchReportFacts {
  const { kind, periodStart, periodEnd, projectIds = [] } = input;
  const journals = repo.listJournalsInRange(periodStart, periodEnd);
  const todos = reportTodos(repo, input, current, journals, projectIds);
  return {
    kind,
    periodStart,
    periodEnd,
    projectIds,
    template,
    current,
    todos,
    // 工作志没有所属项目。限定范围时仍按排除项过滤，不能把跨项目正文混入资料。
    journals: projectIds.length ? [] : journals,
    evidenceAt: projectIds.length ? null : started,
  };
}

export function hasFacts({ items, report: { todos, journals } }: ReportEvidence) {
  return items.length > 0 || todos.length > 0 || journals.some((j) => j.content.trim().length > 0);
}

function references({ items, report }: ReportEvidence, keys: string[]) {
  const facts = new Map<string, WorkbenchEvidenceItemDTO>();
  for (const { key, kind, ref, title, summary, projectId } of items)
    facts.set(key, { key, kind, ref, title, summary, projectId });
  for (const { id, title, status, note, projectId } of report.todos) {
    const key = 'todo:' + id;
    facts.set(key, { key, kind: 'todo', ref: id, title, summary: note || status, projectId });
  }
  for (const { date, content } of report.journals) {
    if (!content.trim()) continue;
    const key = 'journal:' + date;
    facts.set(key, { key, kind: 'journal', ref: date, title: date + ' 工作志', summary: content, projectId: null });
  }
  return [...new Set(keys)].map((key) => {
    const fact = facts.get(key);
    if (!fact)
      throw new AppError(ErrorCode.WorkbenchReportInvalid, 'Reference was not in the collected evidence', { key });
    return fact;
  });
}

export function prepareReport(evidence: ReportEvidence, output: WorkbenchReportResult): ReportWrite {
  const { kind, periodStart, periodEnd, current, template, evidenceAt } = evidence.report;
  checkSuggestionIds(output.tomorrowSuggestions, evidence.report.todos, ErrorCode.WorkbenchReportInvalid);
  return {
    kind,
    periodStart,
    periodEnd,
    ...(current && { id: current.id, updatedAt: current.updatedAt }),
    title: output.title,
    content: output.content,
    templateId: template.id,
    templateName: template.name,
    evidence: references(evidence, output.evidenceKeys),
    evidenceAt,
    manuallyEdited: current?.manuallyEdited ?? false,
    tomorrowSuggestions: output.tomorrowSuggestions,
  };
}

export function prepareAssistantDraft(
  input: SaveWorkbenchReportDraft,
  activity: WorkbenchActivityResponse | undefined,
) {
  const report = activity?.report;
  if (!activity || !report || !input.evidenceKeys?.length)
    throw new AppError(
      ErrorCode.ValidationFailed,
      'Read workbench_activity with reportKind in this turn and cite the returned evidence',
    );
  checkTarget(input, report);
  if (input.id !== report.current?.id || (input.templateId !== undefined && input.templateId !== report.template.id))
    throw new AppError(ErrorCode.ValidationFailed, 'Use the report and template selected in workbench_activity');
  const write = prepareReport(
    { ...activity, report },
    {
      title: input.title,
      content: input.content,
      evidenceKeys: input.evidenceKeys,
      tomorrowSuggestions: input.tomorrowSuggestions ?? [],
    },
  );
  // 只改正文时原样保存旧关联，已删除的原事项也不能因此变成未关联的新建议。
  if (input.tomorrowSuggestions === undefined && report.current)
    write.tomorrowSuggestions = report.current.tomorrowSuggestions;
  // 原稿标题随确认卡一起保留。写入时 confirmedReport 只取持久化字段，不把展示名称当目标。
  return report.current ? { originalTitle: report.current.title, ...write } : write;
}
