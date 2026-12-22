import { TASK_DISPLAY_GROUPS, type TaskDisplayGroup, taskDisplayGroupSchema } from '@aw/shared';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { getRouteApi, Link } from '@tanstack/react-router';
import { useState } from 'react';
import { ROUTE_IDS, ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { EmptyState } from '../../components/empty-state.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { toast } from '../../components/toast.tsx';
import { BATCHES_COPY } from '../../copy/batches.ts';
import { COMMON_COPY, formatDateTime } from '../../copy/common.ts';
import { INITIATIVES_COPY } from '../../copy/initiatives.ts';
import { SCHEDULES_COPY } from '../../copy/schedules.ts';
import { TASKS_COPY as C, TASK_DISPLAY_LABEL } from '../../copy/tasks.ts';
import { WeekSummaryLine } from '../insights/week-summary-line.tsx';
import { projectsQuery } from '../projects/projects.queries.ts';
import { TaskBadge } from './task-badge.tsx';
import styles from './tasks.module.css';
import { taskPagesQuery, useArchiveFinishedTasks } from './tasks.queries.ts';

/** The state filter's value for archived tasks (D219); every other value is a display group. */
const ARCHIVED = 'archived';

const route = getRouteApi(ROUTE_IDS.tasks);

/** Task list (14 §3.7): filter by project and display state, or list the archived tasks (42 §6). */
export function TasksPage() {
  const { projectId, displayGroup, archived } = route.useSearch();
  const [archiving, setArchiving] = useState(false);
  const archiveFinished = useArchiveFinishedTasks();
  const navigate = route.useNavigate();
  const projects = useQuery(projectsQuery);
  const pages = useInfiniteQuery(
    taskPagesQuery({
      ...(projectId === undefined ? {} : { projectId }),
      ...(displayGroup === undefined ? {} : { displayGroup }),
      ...(archived === true ? { archived } : {}),
    }),
  );
  const rows = pages.data?.pages.flatMap((page) => page.items);
  const setFilter = (next: {
    projectId?: string | undefined;
    displayGroup?: TaskDisplayGroup | undefined;
    archived?: boolean | undefined;
  }) => void navigate({ search: (prev) => ({ ...prev, ...next }) });
  const projectName = projects.data?.find((p) => p.id === projectId)?.name ?? null;

  return (
    <div className="page">
      <div className={styles.pageHead}>
        <div className={styles.headText}>
          <h1 className="title">{C.title}</h1>
          <p className="lede">{C.lede}</p>
          <WeekSummaryLine />
        </div>
      </div>
      <div className={styles.toolbar}>
        <div className={styles.navLinks}>
          <Link to={ROUTES.initiatives} className="btn ghost sm">
            {INITIATIVES_COPY.title}
          </Link>
          <Link to={ROUTES.batches} className="btn ghost sm">
            {BATCHES_COPY.title}
          </Link>
          <Link to={ROUTES.schedules} className="btn ghost sm">
            {SCHEDULES_COPY.title}
          </Link>
        </div>
        <div className={styles.filters}>
          <select
            className={`select ctl ${styles.filterSelect}`}
            aria-label={C.allProjects}
            value={projectId ?? ''}
            onChange={(e) => setFilter({ projectId: e.target.value === '' ? undefined : e.target.value })}
          >
            <option value="">{C.allProjects}</option>
            {projects.data?.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <select
            className={`select ctl ${styles.filterSelect}`}
            aria-label={C.allStates}
            value={archived === true ? ARCHIVED : (displayGroup ?? '')}
            onChange={(e) => {
              const { value } = e.target;
              if (value === ARCHIVED) setFilter({ archived: true, displayGroup: undefined });
              else
                setFilter({
                  archived: undefined,
                  displayGroup: value === '' ? undefined : taskDisplayGroupSchema.parse(value),
                });
            }}
          >
            <option value="">{C.allStates}</option>
            {TASK_DISPLAY_GROUPS.map((g) => (
              <option key={g} value={g}>
                {TASK_DISPLAY_LABEL[g]}
              </option>
            ))}
            <option value={ARCHIVED}>{C.archivedFilter}</option>
          </select>
          <Button variant="ghost" size="sm" icon="archive" onClick={() => setArchiving(true)}>
            {C.archiveFinished}
          </Button>
        </div>
      </div>
      {pages.isPending && <p className="hint">{COMMON_COPY.loading}</p>}
      {pages.isError && <ErrorState error={pages.error} onRetry={() => void pages.refetch()} />}
      {rows?.length === 0 &&
        (archived === true ? (
          <EmptyState icon="list" title={C.emptyArchived} />
        ) : (
          <EmptyState icon="list" title={C.empty} body={C.emptyBody} />
        ))}
      {rows !== undefined && rows.length > 0 && (
        <table className={styles.table}>
          <thead>
            <tr>
              <th>{C.columns.title}</th>
              <th>{C.columns.project}</th>
              <th>{C.columns.workflow}</th>
              <th>{C.columns.status}</th>
              <th className={styles.colTime}>{C.columns.updated}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((t) => (
              <tr key={t.id}>
                <td>
                  <Link to={ROUTES.task} params={{ taskId: t.id }} search={{}} className={styles.taskLink}>
                    <span className={`mono ${styles.taskKey}`}>{t.key}</span>{' '}
                    <span className={styles.taskTitle}>{t.title}</span>
                  </Link>
                </td>
                <td className={styles.cellMeta}>{t.project.name}</td>
                <td className={styles.cellMuted}>{t.workflow.name}</td>
                <td>
                  <TaskBadge group={t.displayGroup} />
                </td>
                <td className={styles.cellTime}>{formatDateTime(t.updatedAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <Dialog
        open={archiving}
        onOpenChange={setArchiving}
        title={C.archiveFinishedTitle}
        footer={
          <Button
            variant="primary"
            pending={archiveFinished.isPending}
            onClick={() =>
              archiveFinished.mutate(projectId, {
                onSuccess: ({ archived: count }) => {
                  setArchiving(false);
                  toast(C.archivedCount(count));
                },
              })
            }
          >
            {C.archiveFinishedConfirm}
          </Button>
        }
      >
        <p>{C.archiveFinishedBody(projectName)}</p>
        {archiveFinished.isError && <ErrorState error={archiveFinished.error} />}
      </Dialog>
      {pages.hasNextPage && (
        <div className="row">
          <Button pending={pages.isFetchingNextPage} onClick={() => void pages.fetchNextPage()}>
            {COMMON_COPY.loadMore}
          </Button>
        </div>
      )}
    </div>
  );
}
