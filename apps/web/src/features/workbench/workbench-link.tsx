import { listWorkbenchNotesOp, listWorkbenchTodosOp, type WorkbenchSearchHitDTO, type WorkReference } from '@aw/shared';
import { queryOptions, useMutation, useQueryClient } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import { callOperation } from '../../api/client.ts';
import { ROUTES } from '../../app/routes.ts';
import { ErrorState } from '../../components/error-state.tsx';
import { PERSONAL_WORKBENCH_COPY as C } from '../../copy/personal-workbench.ts';
import { useUiStore } from '../../state/ui.store.ts';

type RecordRef = Extract<WorkReference, { kind: 'todo' | 'note' }>;
type Target = Pick<WorkbenchSearchHitDTO, 'kind' | 'id'>;
export type WorkbenchLocation = Target & { date?: string };
declare module '@tanstack/react-router' {
  interface HistoryState {
    workbenchRecord?: Target;
    workbenchSearch?: string;
  }
}

export function recordAnchor(kind: Target['kind'], id: string) {
  return `workbench-${kind}-${id}`;
}

// 历史里只记 ID。打开时读取目标，离开就丢弃查到的日期，前进时重新定位顺延后的待办。
export function workbenchLocationQuery(target?: Target, visit?: string) {
  return queryOptions({
    queryKey: ['workbench-location', target?.kind, target?.id, visit],
    enabled: !!target,
    gcTime: 0,
    staleTime: Infinity,
    queryFn: async (): Promise<WorkbenchLocation | null> => {
      if (!target) return null;
      const { kind, id } = target;
      if (kind === 'todo') {
        const [todo] = (await callOperation(listWorkbenchTodosOp, { ids: id })).items;
        return todo ? { kind, id, date: todo.date } : null;
      }
      if (kind === 'note') {
        const [note] = (await callOperation(listWorkbenchNotesOp, { id })).items;
        return note ? { kind, id } : null;
      }
      return kind === 'journal' ? { kind, id, date: id } : { kind, id };
    },
  });
}

// 同一窗口只有最后一次点击可以打开记录。历史入口预读的位置与目的页使用相同的本次访问标识。
let latestVisit: string | undefined;

export function useOpenWorkbenchRecord() {
  const router = useRouter();
  return async ({ kind, id }: Target, query?: string, assistantReturn?: string) => {
    const visit = assistantReturn ?? crypto.randomUUID();
    latestVisit = visit;
    // 点击命中才记一次搜索位置，后退可以继续选择同一批结果。
    if (query) await router.navigate({ to: ROUTES.workbench, replace: true, state: { workbenchSearch: query } });
    if (latestVisit !== visit) return;
    if (assistantReturn) useUiStore.getState().setAssistantOpen(false);
    await router.navigate({
      to: ROUTES.workbench,
      hash: recordAnchor(kind, id),
      state: { workVisit: visit, workbenchRecord: { kind, id }, ...(assistantReturn && { assistantReturn }) },
    });
  };
}

export function WorkbenchLink({ record }: { record: RecordRef }) {
  const router = useRouter();
  const client = useQueryClient();
  const open = useOpenWorkbenchRecord();
  const lookup = useMutation({
    mutationFn: (visit: string) => client.fetchQuery(workbenchLocationQuery(record, visit)),
  });
  const label = C.recordKind[record.kind];
  if (lookup.data === null) return <span className="hint">{C.deletedRecord(label)}</span>;
  return (
    <>
      <button
        type="button"
        className="chip ellipsis"
        disabled={lookup.isPending}
        onClick={() => {
          const visit = crypto.randomUUID();
          latestVisit = visit;
          const origin = router.state.location;
          lookup.mutate(visit, {
            onSuccess(target) {
              if (!target || visit !== latestVisit || origin !== router.state.location) return;
              void open(target, undefined, visit);
            },
          });
        }}
      >
        {label}
      </button>
      {lookup.error && <ErrorState error={lookup.error} />}
    </>
  );
}
