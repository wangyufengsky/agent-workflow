import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { ROUTES } from '../../app/routes.ts';
import { EmptyState } from '../../components/empty-state.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { COMMON_COPY } from '../../copy/common.ts';
import { SCHEDULES_COPY as C } from '../../copy/schedules.ts';
import { RULES_COPY as R } from '../../copy/session-rules.ts';
import { RulePanel } from '../assistant/rule-panel.tsx';
import { projectsQuery } from '../projects/projects.queries.ts';
import { ScheduleCard } from './schedule-card.tsx';
import { schedulesQuery } from './schedules.queries.ts';

/** Every schedule, newest first (22 §7). */
export function SchedulesPage() {
  const [tab, show] = useState<'all' | 'chats' | 'workflows'>('all');
  const schedules = useQuery(schedulesQuery());
  const hasProjects = (useQuery(projectsQuery).data?.length ?? 0) > 0;
  return (
    <div className="page">
      <div className="page-head">
        <div className="grow">
          <h1 className="title">{C.title}</h1>
          <p className="lede">{R.help}</p>
        </div>
        {hasProjects && (
          <Link to={ROUTES.scheduleNew} className="btn primary">
            {C.create}
          </Link>
        )}
      </div>
      <div className="row">
        {(['all', 'chats', 'workflows'] as const).map((k) => (
          <button
            type="button"
            className={tab === k ? 'btn secondary sm' : 'btn ghost sm'}
            key={k}
            aria-pressed={tab === k}
            onClick={() => show(k)}
          >
            {k === 'all' ? R.allTab : R[k]}
          </button>
        ))}
      </div>
      {tab !== 'workflows' && <RulePanel />}
      {tab !== 'chats' && (
        <>
          <h2 className="section-title">{R.workflowHeading}</h2>
          {schedules.isPending && <p className="hint">{COMMON_COPY.loading}</p>}
          {schedules.isError && <ErrorState error={schedules.error} onRetry={() => void schedules.refetch()} />}
          {schedules.data?.length === 0 && <EmptyState icon="clock" title={C.empty} body={C.emptyBody} />}
          <div className="grid-2">
            {schedules.data?.map((s) => (
              <ScheduleCard key={s.id} schedule={s} />
            ))}
          </div>
        </>
      )}
    </div>
  );
}
