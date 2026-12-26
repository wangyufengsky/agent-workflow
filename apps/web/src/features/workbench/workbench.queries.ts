import {
  type ArrangeWorkbenchTomorrow,
  appendWorkbenchJournalOp,
  arrangeWorkbenchTomorrowOp,
  carryOverWorkbenchTodosOp,
  deleteWorkbenchNoteOp,
  deleteWorkbenchReportOp,
  deleteWorkbenchTemplateOp,
  deleteWorkbenchTodoOp,
  ErrorCode,
  type ErrorInfo,
  exportWorkbenchMarkdownOp,
  finalizeWorkbenchReportOp,
  type GenerateWorkbenchReport,
  generateWorkbenchReportOp,
  getWorkbenchDayOp,
  getWorkbenchReportOp,
  listWorkbenchNotesOp,
  listWorkbenchReportsOp,
  listWorkbenchTemplatesOp,
  listWorkbenchTodosOp,
  previewWorkbenchExportOp,
  reopenWorkbenchReportOp,
  type SaveWorkbenchJournal,
  type SaveWorkbenchNote,
  saveWorkbenchJournalOp,
  saveWorkbenchNoteOp,
  searchWorkbenchOp,
  type UpdateWorkbenchReport,
  updateWorkbenchReportOp,
  upsertWorkbenchTemplateOp,
  upsertWorkbenchTodoOp,
  type WorkbenchNoteDTO,
  type WorkbenchReportDTO,
  WorkbenchReportKind,
  workbenchReportSchema,
} from '@aw/shared';
import {
  type QueryClient,
  queryOptions,
  skipToken,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { type RefObject, useSyncExternalStore } from 'react';
import { ApiError, callOperation } from '../../api/client.ts';
import { queryKeys } from '../../api/query-keys.ts';
import { refreshServerQueries } from '../../api/refresh-server-queries.ts';

export const workbenchTodosQuery = (date: string) =>
  queryOptions({
    queryKey: queryKeys.workbenchTodos(date),
    queryFn: async () => (await callOperation(listWorkbenchTodosOp, { date })).items,
  });

export const workbenchTodosByIdsQuery = (ids: string) =>
  queryOptions({
    queryKey: queryKeys.workbenchTodosByIds(ids),
    queryFn: async () => (await callOperation(listWorkbenchTodosOp, { ids })).items,
    enabled: ids.length > 0,
  });

export const workbenchDayQuery = (date: string) =>
  queryOptions({
    queryKey: queryKeys.workbenchDay(date),
    // 同一天的连续刷新会排队等待相同地址的旧读取。将失效和离开的取消信号传到浏览器。
    queryFn: ({ signal }) => callOperation(getWorkbenchDayOp, { date }, signal),
  });

export const workbenchReportsQuery = (kind?: WorkbenchReportKind) =>
  queryOptions({
    queryKey: queryKeys.workbenchReports({ kind }),
    queryFn: async () => (await callOperation(listWorkbenchReportsOp, kind ? { kind } : {})).items,
  });

export const workbenchReportQuery = (id: string | null) =>
  queryOptions({
    queryKey: queryKeys.workbenchReport(id ?? ''),
    queryFn: () => callOperation(getWorkbenchReportOp, { id: id as string }),
    enabled: id !== null && id.length > 0,
  });

// 当天记录和报告列表可直接提供正文。选中项不在当前结果内时才按 ID 查询。
export function useWorkbenchReport(id: string | null, row?: WorkbenchReportDTO | null) {
  const match = row?.id === id ? row : undefined;
  const { data, error } = useQuery({ ...workbenchReportQuery(id), enabled: id !== null && !match });
  return {
    report: match && (!data || match.updatedAt >= data.updatedAt) ? match : data,
    error: match ? null : error,
  };
}

export const workbenchNotesQuery = (projectId?: string) =>
  queryOptions({
    queryKey: queryKeys.workbenchNotes({ projectId }),
    queryFn: async () => (await callOperation(listWorkbenchNotesOp, projectId ? { projectId } : {})).items,
  });

export const workbenchTemplatesQuery = queryOptions({
  queryKey: queryKeys.workbenchTemplates,
  queryFn: async () => (await callOperation(listWorkbenchTemplatesOp, {})).items,
});

export const workbenchSearchQuery = (q: string) =>
  queryOptions({
    queryKey: queryKeys.workbenchSearch(q),
    queryFn: () => callOperation(searchWorkbenchOp, { q }),
    select: ({ notes, todos, journals, reports }) => [...notes, ...todos, ...journals, ...reports],
    enabled: q.trim().length > 0,
  });

export const workbenchExportPreviewQuery = queryOptions({
  queryKey: queryKeys.workbenchExportPreview,
  queryFn: () => callOperation(previewWorkbenchExportOp, {}),
});

// 需要等列表出现新对象时返回这次刷新。编辑失败则立即将错误交给输入区，刷新放到后台。
function useInvalidateWorkbench() {
  const qc = useQueryClient();
  return () => qc.invalidateQueries({ queryKey: queryKeys.workbenchAll });
}

// 切页时列表可能不再订阅查询，先用回执更新缓存。更晚的外部写入仍以新版本为准。
function reflectSave<Row extends { id: string; updatedAt: number }>(saved: Row) {
  return (items: Row[] | undefined) =>
    items?.map((item) => (item.id === saved.id && item.updatedAt < saved.updatedAt ? saved : item));
}

export function useSaveJournal() {
  const qc = useQueryClient();
  const invalidate = useInvalidateWorkbench();
  return useMutation({
    mutationFn: (input: SaveWorkbenchJournal) => callOperation(saveWorkbenchJournalOp, input),
    onSuccess: (journal) => {
      qc.setQueryData(workbenchDayQuery(journal.date).queryKey, (day) =>
        day && day.journal.updatedAt < journal.updatedAt ? { ...day, journal } : day,
      );
      void invalidate();
    },
    // PUT 已经失败就把结果交给编辑器。日视图还会读取各项目的 Git，不能让它阻塞冲突提示。
    onError: (_error, { date }) => {
      void qc.invalidateQueries({ queryKey: workbenchDayQuery(date).queryKey });
    },
  });
}

export function useAppendJournal() {
  const invalidate = useInvalidateWorkbench();
  return useMutation({
    mutationFn: (input: { date: string; content: string; heading?: string }) =>
      callOperation(appendWorkbenchJournalOp, input),
    onSuccess: invalidate,
  });
}

export function useUpsertTodo() {
  const invalidate = useInvalidateWorkbench();
  return useMutation({
    mutationFn: (
      input: Parameters<
        typeof callOperation<typeof upsertWorkbenchTodoOp.input, typeof upsertWorkbenchTodoOp.output>
      >[1],
    ) => callOperation(upsertWorkbenchTodoOp, input),
    onSuccess: invalidate,
  });
}

export function useCarryOverTodos() {
  const invalidate = useInvalidateWorkbench();
  return useMutation({
    mutationFn: async (input: { ids: string[]; targetDate: string }) => {
      const BATCH = 100;
      const items = [];
      for (let i = 0; i < input.ids.length; i += BATCH) {
        const res = await callOperation(carryOverWorkbenchTodosOp, {
          ids: input.ids.slice(i, i + BATCH),
          targetDate: input.targetDate,
        });
        items.push(...res.items);
      }
      return { items };
    },
    onSuccess: invalidate,
  });
}

export function useDeleteTodo() {
  const invalidate = useInvalidateWorkbench();
  return useMutation({
    mutationFn: (id: string) => callOperation(deleteWorkbenchTodoOp, { id }),
    onSuccess: invalidate,
  });
}

export function useSaveNote() {
  const qc = useQueryClient();
  const invalidate = useInvalidateWorkbench();
  return useMutation({
    mutationFn: (input: SaveWorkbenchNote) => callOperation(saveWorkbenchNoteOp, input),
    onSuccess: (note, input) => {
      if (!input.id) return invalidate();
      qc.setQueriesData<WorkbenchNoteDTO[]>({ queryKey: queryKeys.workbenchNotes({}) }, reflectSave(note));
      void invalidate();
    },
    onError: () => {
      void invalidate();
    },
  });
}

export function useDeleteNote() {
  const qc = useQueryClient();
  const invalidate = useInvalidateWorkbench();
  return useMutation({
    mutationFn: ({ id }: { id: string; onDeleted(): void }) => callOperation(deleteWorkbenchNoteOp, { id }),
    // 离开笔记页也要清掉已删除的草稿和缓存，避免回去时重新选中它。
    onSuccess: (_result, { id, onDeleted }) => {
      qc.setQueriesData<WorkbenchNoteDTO[]>({ queryKey: queryKeys.workbenchNotes({}) }, (items) =>
        items?.filter((note) => note.id !== id),
      );
      onDeleted();
      return invalidate();
    },
  });
}

export type PrepareReport = (
  input: GenerateWorkbenchReport,
  ready: (saved?: WorkbenchReportDTO) => void,
) => void | Promise<void>;

// 等待当前输入保存和选稿是同一次操作。切页或收起卡片时，reset 会一起撤销后续的整理回调。
export function useReportTarget(prepare: RefObject<PrepareReport | null>) {
  return useMutation({
    mutationFn: async ({
      input,
      report,
    }: {
      input: GenerateWorkbenchReport;
      report?: WorkbenchReportDTO | undefined;
    }) => {
      let target = report;
      if (prepare.current) {
        let ready = false;
        await prepare.current(input, (saved) => {
          ready = true;
          if (saved && saved.id === report?.id) target = saved;
        });
        if (!ready) return;
      }
      if (target) return target;
      // 先确认是否只有一份。多份时仍由整理操作返回全部候选 ID，选稿不读取整天的活动。
      const { kind, periodStart, periodEnd } = input;
      const { items } = await callOperation(listWorkbenchReportsOp, { kind, periodStart, periodEnd, limit: 2 });
      return items.length === 1 ? items[0] : null;
    },
  });
}

export function useGenerateReport() {
  // 整理被拒没有写入，立即显示原因或选稿框，不等待活动重新汇集。
  const { onSuccess } = useSavedReport();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: GenerateWorkbenchReport) => callOperation(generateWorkbenchReportOp, input),
    onSuccess(report, input) {
      // 未指定 ID 的首次整理成功后，当天有唯一目标。切日返回不必等时间线才能看到这份新稿。
      if (report.kind === WorkbenchReportKind.Daily && !input.reportId) {
        qc.setQueryData(workbenchDayQuery(report.periodStart).queryKey, (day) =>
          day && !day.latestDailyReport ? { ...day, latestDailyReport: report } : day,
        );
      }
      onSuccess(report);
    },
  });
}

type ReportPeriod = Pick<WorkbenchReportDTO, 'kind' | 'periodStart' | 'periodEnd'>;

const failureRetention = { gcTime: Infinity };
export const reportFailuresQuery = queryOptions<Array<ReportPeriod & { error: ErrorInfo }>>({
  queryKey: queryKeys.workbenchReportFailures,
  queryFn: skipToken,
  ...failureRetention,
});

// 定时失败不会写入一份报告。成功事件只清除相同周期的提示。
export function setReportFailure(
  client: QueryClient,
  { kind, periodStart, periodEnd }: ReportPeriod,
  error?: ErrorInfo,
) {
  // 用户可能还没打开过工作台，此时 SSE 的首次写入也需要在本次启动期间保留。
  if (!client.getQueryState(reportFailuresQuery.queryKey)) {
    if (!error) return;
    client.setQueryDefaults(reportFailuresQuery.queryKey, failureRetention);
  }
  client.setQueryData(reportFailuresQuery.queryKey, (current = []) => {
    const remaining = current.filter(
      (item) => item.kind !== kind || item.periodStart !== periodStart || item.periodEnd !== periodEnd,
    );
    return error ? [...remaining, { kind, periodStart, periodEnd, error }] : remaining;
  });
}

function useSavedReport() {
  const qc = useQueryClient();
  const invalidate = useInvalidateWorkbench();
  return {
    onSuccess: (report: WorkbenchReportDTO) => {
      qc.setQueriesData<WorkbenchReportDTO[]>({ queryKey: queryKeys.workbenchReports({}) }, reflectSave(report));
      qc.setQueryData(workbenchReportQuery(report.id).queryKey, (old) =>
        !old || old.updatedAt < report.updatedAt ? report : old,
      );
      void refreshServerQueries(qc, queryKeys.workbenchAll);
    },
    onError: () => {
      void invalidate();
    },
  };
}

export function useArrangeTomorrow() {
  const { onSuccess: reflectReport, onError: invalidate } = useSavedReport();
  return useMutation({
    mutationFn: (input: ArrangeWorkbenchTomorrow) => callOperation(arrangeWorkbenchTomorrowOp, input),
    onSuccess: reflectReport,
    onError: (error) => {
      if (error instanceof ApiError && error.code === ErrorCode.WorkbenchEditConflict) {
        const latest = workbenchReportSchema.safeParse(error.details?.report);
        if (latest.success) return reflectReport(latest.data);
      }
      invalidate();
    },
  });
}

export function useUpdateReport() {
  return useMutation({
    mutationFn: (input: UpdateWorkbenchReport) => callOperation(updateWorkbenchReportOp, input),
    ...useSavedReport(),
  });
}

export function useFinalizeReport(id: string) {
  const mutationKey = [finalizeWorkbenchReportOp.id, id];
  const mutation = useMutation({
    mutationKey,
    mutationFn: (updatedAt: number) => callOperation(finalizeWorkbenchReportOp, { id, updatedAt }),
    ...useSavedReport(),
  });
  // 定稿开始就要只读。批量通知之前仍可能收到一次键盘输入，直接订阅这份报告的在途状态。
  const client = useQueryClient();
  const pending = useSyncExternalStore(
    client.getMutationCache().subscribe,
    () => client.isMutating({ mutationKey }) > 0,
  );
  return { pending, error: mutation.error, mutate: mutation.mutate };
}

export function useReopenReport() {
  const invalidate = useInvalidateWorkbench();
  return useMutation({
    mutationFn: (id: string) => callOperation(reopenWorkbenchReportOp, { id }),
    onSuccess: invalidate,
  });
}

export function useDeleteReport(onDelete: (id: string) => void) {
  const qc = useQueryClient();
  const invalidate = useInvalidateWorkbench();
  return useMutation({
    mutationFn: ({ id }: WorkbenchReportDTO) => callOperation(deleteWorkbenchReportOp, { id }),
    onSuccess: async (_result, { id, kind, periodStart }) => {
      if (kind === WorkbenchReportKind.Daily) {
        // 报告页删除后，未显示的今日页可能仍在读取旧卡片。
        const { queryKey } = workbenchDayQuery(periodStart);
        await qc.cancelQueries({ queryKey });
        qc.setQueryData(queryKey, (day) =>
          day?.latestDailyReport?.id === id ? { ...day, latestDailyReport: null } : day,
        );
      }
      onDelete(id);
      return invalidate();
    },
  });
}

export function useUpsertTemplate() {
  const qc = useQueryClient();
  const invalidate = useInvalidateWorkbench();
  return useMutation({
    mutationFn: (
      input: Parameters<
        typeof callOperation<typeof upsertWorkbenchTemplateOp.input, typeof upsertWorkbenchTemplateOp.output>
      >[1],
    ) => callOperation(upsertWorkbenchTemplateOp, input),
    onSuccess: (saved) => {
      // 先使用真实写入回执。即使下一次读取失败，也能继续编辑刚保存或新建的模板。
      qc.setQueryData(workbenchTemplatesQuery.queryKey, (items = []) => {
        const list = items.map((item) => {
          if (item.id === saved.id) return (item.updatedAt ?? 0) > (saved.updatedAt ?? 0) ? item : saved;
          return saved.isDefault && item.kind === saved.kind && item.isDefault ? { ...item, isDefault: false } : item;
        });
        return list.some((item) => item.id === saved.id) ? list : [...list, saved];
      });
      return invalidate();
    },
  });
}

export function useDeleteTemplate() {
  const qc = useQueryClient();
  const invalidate = useInvalidateWorkbench();
  return useMutation({
    mutationFn: (id: string) => callOperation(deleteWorkbenchTemplateOp, { id }),
    onSuccess: (_, id) => {
      qc.setQueryData(workbenchTemplatesQuery.queryKey, (items) => items?.filter((item) => item.id !== id));
      return invalidate();
    },
  });
}

export function useExportMarkdown() {
  return useMutation({
    mutationFn: (input: { targetDir: string; overwrite?: boolean }) => callOperation(exportWorkbenchMarkdownOp, input),
  });
}
