import { useInfiniteQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ErrorState } from '../../components/error-state.tsx';
import { COMMON_COPY } from '../../copy/common.ts';
import { NAV_COPY as C } from '../../copy/nav.ts';
import { TASK_DISPLAY_LABEL } from '../../copy/tasks.ts';
import { openWorkspaceTab } from '../../features/assistant/workspace-state.ts';
import { DEFAULT_START_WORKFLOW } from '../../features/home/workflow-icon.ts';
import { taskPagesQuery } from '../../features/tasks/tasks.queries.ts';
import { useTextDraft } from '../../state/use-text-draft.ts';
import { ROUTES } from '../routes.ts';

export const START_TASK = { to: ROUTES.home, search: { workflow: DEFAULT_START_WORKFLOW } } as const;

export function TaskPanel({ conversationId }: { conversationId: string }) {
  const tasks = useInfiniteQuery(taskPagesQuery());
  const [query, setQuery] = useTextDraft(`task-filter:${conversationId}`);
  const items = tasks.data?.pages
    .flatMap((p) => p.items)
    .filter((t) =>
      [t.key, t.title, t.project.name, TASK_DISPLAY_LABEL[t.displayGroup]]
        .join(' ')
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
    );
  return (
    <section className="col" aria-label={C.tasks}>
      <div className="row">
        <Link className="btn primary" {...START_TASK}>
          {C.startTask}
        </Link>
        <Link className="btn" to={ROUTES.tasks}>
          {C.taskCenter}
        </Link>
      </div>
      <input
        className="input"
        type="search"
        aria-label={C.filterTasks}
        placeholder={C.filterTasks}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      {tasks.isError && <ErrorState error={tasks.error} onRetry={() => void tasks.refetch()} />}
      {tasks.isPending && <p className="hint">{COMMON_COPY.loading}</p>}
      {items?.map((t) => {
        const details = (
          <>
            <span className="ellipsis">{t.title}</span>
            <small className="hint ellipsis">
              {t.project.name} · {t.key} · {TASK_DISPLAY_LABEL[t.displayGroup]}
            </small>
          </>
        );
        return conversationId ? (
          <button
            className="col card pad"
            type="button"
            key={t.id}
            onClick={() => openWorkspaceTab(conversationId, { kind: 'task', id: t.id, title: t.title })}
          >
            {details}
          </button>
        ) : (
          <Link className="col card pad" key={t.id} to={ROUTES.task} params={{ taskId: t.id }}>
            {details}
          </Link>
        );
      })}
      {items?.length === 0 && <p className="hint">{C.noTasks}</p>}
      {tasks.hasNextPage && (
        <button
          type="button"
          className="btn"
          disabled={tasks.isFetchingNextPage}
          onClick={() => void tasks.fetchNextPage()}
        >
          {COMMON_COPY.loadMore}
        </button>
      )}
    </section>
  );
}
