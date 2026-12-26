import {
  ErrorCode,
  type WorkbenchReportDTO,
  WorkbenchReportKind,
  type WorkbenchTodoDTO,
  WorkbenchTodoStatus,
  workbenchTodoTitleSchema,
} from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { ApiError } from '../../api/client.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { COMMON_COPY } from '../../copy/common.ts';
import { PERSONAL_WORKBENCH_COPY as C } from '../../copy/personal-workbench.ts';
import { projectsQuery } from '../projects/projects.queries.ts';
import styles from './workbench.module.css';
import { useArrangeTomorrow, workbenchTodosByIdsQuery } from './workbench.queries.ts';
import { shiftLocalDate } from './workbench-date.ts';

type Props = {
  report: WorkbenchReportDTO;
  disabled: boolean;
  afterSave?: ((proceed: (saved: WorkbenchReportDTO, stillHere: boolean) => void) => Promise<void>) | undefined;
};

function statusOf(todo: WorkbenchTodoDTO, target: string) {
  if (todo.status === WorkbenchTodoStatus.Done) return C.alreadyDone;
  if (todo.date === target) return C.alreadyArranged;
  if (todo.date > target) return C.movedLater(todo.date);
  return null;
}

export function TomorrowPlan({ report, disabled, afterSave }: Props) {
  const target = shiftLocalDate(report.periodEnd, 1);
  const suggestions = report.kind === WorkbenchReportKind.Daily ? report.tomorrowSuggestions : [];
  const ids = [...new Set(suggestions.flatMap(({ todoId }) => (todoId ? [todoId] : [])))].sort().join(',');
  const linked = useQuery(workbenchTodosByIdsQuery(ids));
  const { data: projects = [] } = useQuery({ ...projectsQuery, enabled: !!ids });
  const arrange = useArrangeTomorrow();
  const [waiting, setWaiting] = useState(false);
  const [selection, setSelection] = useState<{ updatedAt: number; positions: number[] } | null>(null);
  const busy = waiting || arrange.isPending;
  const conflict = arrange.error instanceof ApiError && arrange.error.code === ErrorCode.WorkbenchEditConflict;
  if (!suggestions.length && !conflict) return null;
  const unavailable = linked.isError ? C.todoUnavailable : linked.isPending ? COMMON_COPY.loading : null;
  const rows = suggestions.map(({ text, todoId }, position) => {
    const todo = todoId ? linked.data?.find((item) => item.id === todoId) : undefined;
    const project = todo?.projectId ? projects.find((item) => item.id === todo.projectId)?.name : undefined;
    const detail = [project, todo?.title !== text ? todo?.title : undefined].filter(Boolean).join(' · ');
    const locked = todoId
      ? (unavailable ?? (todo ? statusOf(todo, target) : C.deletedTodo))
      : workbenchTodoTitleSchema.safeParse(text).success
        ? null
        : C.suggestionTooLong;
    return { position, text, detail, locked, label: locked ?? (todoId ? C.carryOriginal : C.newSuggestion) };
  });

  // 位置只指向用户看到的这一版。任一勾选失效时，不能悄悄提交剩下的项。
  const changed = selection && selection.updatedAt !== report.updatedAt;
  const invalid = selection?.positions.some((i) => rows[i]?.locked);
  const selected = changed || invalid ? [] : (selection?.positions ?? []);

  function toggle(position: number, checked: boolean) {
    arrange.reset();
    const positions = checked ? [...selected, position] : selected.filter((i) => i !== position);
    setSelection(positions.length ? { updatedAt: report.updatedAt, positions } : null);
  }

  async function submit() {
    const send = (saved: WorkbenchReportDTO) => {
      arrange.mutate(
        { id: saved.id, updatedAt: saved.updatedAt, positions: selected },
        { onSuccess: () => setSelection(null) },
      );
    };
    if (!afterSave) return send(report);
    setWaiting(true);
    try {
      await afterSave((saved, stillHere) => {
        if (stillHere) send(saved);
      });
    } finally {
      setWaiting(false);
    }
  }

  return (
    <section aria-label={C.tomorrowPlan} className={styles.tomorrowPlan}>
      <div className={styles.planHeader}>
        <strong>{C.tomorrowPlan}</strong>
        <time dateTime={target}>{target}</time>
      </div>
      {linked.isError && <ErrorState error={linked.error} onRetry={() => void linked.refetch()} />}
      {rows.map(({ position, text, detail, locked, label }) => (
        <label key={`${position}-${text}`} className={styles.planItem}>
          <input
            type="checkbox"
            disabled={!!locked || busy || disabled}
            checked={selected.includes(position)}
            onChange={(event) => toggle(position, event.currentTarget.checked)}
          />
          <span>
            {text}
            {detail && <small>{detail}</small>}
          </span>
          <span className={styles.planStatus}>{label}</span>
        </label>
      ))}
      {arrange.error ? (
        <ErrorState error={arrange.error} message={conflict ? C.planChanged : undefined} />
      ) : (
        !busy &&
        (changed || invalid) && (
          <span role="status" className="hint">
            {changed ? C.planChanged : C.todoChanged}
          </span>
        )
      )}
      <div className={styles.planActions}>
        <span role="status" className="hint">
          {selected.length ? C.selectedTomorrow(selected.length) : null}
        </span>
        <Button size="sm" pending={busy} disabled={disabled || !selected.length} onClick={() => void submit()}>
          {C.arrangeTomorrow}
        </Button>
      </div>
    </section>
  );
}
