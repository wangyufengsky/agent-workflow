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
  saveWorkbenchJournalOp,
  saveWorkbenchNoteOp,
  saveWorkbenchReportDraftOp,
  searchWorkbenchOp,
  updateWorkbenchReportOp,
  upsertWorkbenchTemplateOp,
  upsertWorkbenchTodoOp,
  type WorkbenchReportKind,
  type WorkbenchTemplateKind,
} from '@aw/shared';
import { queryOptions, useMutation, useQueryClient } from '@tanstack/react-query';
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

export function useSaveJournal() {
  const invalidate = useInvalidateWorkbench();
  return useMutation({
    mutationFn: (input: { date: string; content: string; excludedActivityKeys?: string[] }) =>
      callOperation(saveWorkbenchJournalOp, input),
    onSuccess: invalidate,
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
  const invalidate = useInvalidateWorkbench();
  return useMutation({
    mutationFn: (
      input: Parameters<typeof callOperation<typeof saveWorkbenchNoteOp.input, typeof saveWorkbenchNoteOp.output>>[1],
    ) => callOperation(saveWorkbenchNoteOp, input),
    onSuccess: invalidate,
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

export function useUpdateReport() {
  const invalidate = useInvalidateWorkbench();
  return useMutation({
    mutationFn: (input: { id: string; title?: string; content?: string }) =>
      callOperation(updateWorkbenchReportOp, input),
    onSuccess: invalidate,
  });
}

export function useFinalizeReport() {
  const invalidate = useInvalidateWorkbench();
  return useMutation({
    mutationFn: (id: string) => callOperation(finalizeWorkbenchReportOp, { id }),
    onSuccess: invalidate,
  });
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
