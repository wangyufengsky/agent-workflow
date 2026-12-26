import {
  appendWorkbenchJournalOp,
  carryOverWorkbenchTodosOp,
  deleteWorkbenchNoteOp,
  deleteWorkbenchReportOp,
  deleteWorkbenchTemplateOp,
  deleteWorkbenchTodoOp,
  exportWorkbenchMarkdownOp,
  finalizeWorkbenchReportOp,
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
  saveWorkbenchReportDraftOp,
  searchWorkbenchOp,
  type UpdateWorkbenchReport,
  updateWorkbenchReportOp,
  upsertWorkbenchTemplateOp,
  upsertWorkbenchTodoOp,
  type WorkbenchNoteDTO,
  type WorkbenchReportDTO,
  type WorkbenchReportKind,
  type WorkbenchTemplateKind,
} from '@aw/shared';
import { queryOptions, useMutation, useQueryClient } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import { callOperation } from '../../api/client.ts';
import { queryKeys } from '../../api/query-keys.ts';

export const workbenchTodosQuery = (date: string) =>
  queryOptions({
    queryKey: queryKeys.workbenchTodos(date),
    queryFn: async () => (await callOperation(listWorkbenchTodosOp, { date })).items,
  });

export const workbenchDayQuery = (date: string) =>
  queryOptions({
    queryKey: queryKeys.workbenchDay(date),
    queryFn: () => callOperation(getWorkbenchDayOp, { date }),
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
    enabled: q.trim().length > 0,
  });

export const workbenchExportPreviewQuery = queryOptions({
  queryKey: queryKeys.workbenchExportPreview,
  queryFn: () => callOperation(previewWorkbenchExportOp, {}),
});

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
    onError: invalidate,
  });
}

export function useDeleteNote() {
  const invalidate = useInvalidateWorkbench();
  return useMutation({
    mutationFn: (id: string) => callOperation(deleteWorkbenchNoteOp, { id }),
    onSuccess: invalidate,
  });
}

export function useGenerateReport() {
  const invalidate = useInvalidateWorkbench();
  return useMutation({
    mutationFn: (input: {
      kind: WorkbenchTemplateKind;
      periodStart: string;
      periodEnd: string;
      templateId?: string;
      reportId?: string;
      updatedAt?: number;
      useAi?: boolean;
    }) => callOperation(generateWorkbenchReportOp, input),
    onSuccess: invalidate,
  });
}

export function useSaveReportDraft() {
  const invalidate = useInvalidateWorkbench();
  return useMutation({
    mutationFn: (
      input: Parameters<
        typeof callOperation<typeof saveWorkbenchReportDraftOp.input, typeof saveWorkbenchReportDraftOp.output>
      >[1],
    ) => callOperation(saveWorkbenchReportDraftOp, input),
    onSuccess: invalidate,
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
      void invalidate();
    },
    onError: invalidate,
  };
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

export function useDeleteReport() {
  const invalidate = useInvalidateWorkbench();
  return useMutation({
    mutationFn: (id: string) => callOperation(deleteWorkbenchReportOp, { id }),
    onSuccess: invalidate,
  });
}

export function useUpsertTemplate() {
  const invalidate = useInvalidateWorkbench();
  return useMutation({
    mutationFn: (
      input: Parameters<
        typeof callOperation<typeof upsertWorkbenchTemplateOp.input, typeof upsertWorkbenchTemplateOp.output>
      >[1],
    ) => callOperation(upsertWorkbenchTemplateOp, input),
    onSuccess: invalidate,
  });
}

export function useDeleteTemplate() {
  const invalidate = useInvalidateWorkbench();
  return useMutation({
    mutationFn: (id: string) => callOperation(deleteWorkbenchTemplateOp, { id }),
    onSuccess: invalidate,
  });
}

export function useExportMarkdown() {
  return useMutation({
    mutationFn: (input: { targetDir: string; overwrite?: boolean }) => callOperation(exportWorkbenchMarkdownOp, input),
  });
}
