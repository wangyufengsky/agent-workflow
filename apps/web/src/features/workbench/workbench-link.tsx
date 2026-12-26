import { listWorkbenchNotesOp, listWorkbenchTodosOp, type WorkReference } from '@aw/shared';
import { useMutation } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import { callOperation } from '../../api/client.ts';
import { ROUTES } from '../../app/routes.ts';
import { ErrorState } from '../../components/error-state.tsx';
import { PERSONAL_WORKBENCH_COPY as C } from '../../copy/personal-workbench.ts';
import { useUiStore } from '../../state/ui.store.ts';

type RecordRef = Extract<WorkReference, { kind: 'todo' | 'note' }>;
export type WorkbenchLocation = { kind: 'todo'; id: string; date: string } | { kind: 'note'; id: string };
declare module '@tanstack/react-router' {
  interface HistoryState {
    workbenchRecord?: WorkbenchLocation;
  }
}

export function recordAnchor(kind: RecordRef['kind'], id: string) {
  return `workbench-${kind}-${id}`;
}

// 待办可能已顺延。只在用户打开时按 ID 查位置，不在聊天中读取工作台列表。
async function locate({ kind, id }: RecordRef): Promise<WorkbenchLocation | null> {
  if (kind === 'todo') {
    const [todo] = (await callOperation(listWorkbenchTodosOp, { ids: id })).items;
    return todo ? { kind, id, date: todo.date } : null;
  }
  const [note] = (await callOperation(listWorkbenchNotesOp, { id })).items;
  return note ? { kind, id } : null;
}

// 同一窗口的多条历史消息各有自己的查询。只有最近点击的入口可以切换页面。
let latestVisit: string | undefined;

export function WorkbenchLink({ record }: { record: RecordRef }) {
  const router = useRouter();
  const lookup = useMutation({ mutationFn: locate });
  const label = record.kind === 'todo' ? C.todoReference : C.noteReference;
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
          lookup.mutate(record, {
            onSuccess(target) {
              if (!target || visit !== latestVisit || origin !== router.state.location) return;
              useUiStore.getState().setAssistantOpen(false);
              void router.navigate({
                to: ROUTES.workbench,
                hash: recordAnchor(target.kind, target.id),
                state: { assistantReturn: visit, workbenchRecord: target },
              });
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
