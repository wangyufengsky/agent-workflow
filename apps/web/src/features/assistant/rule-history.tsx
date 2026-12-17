import { RuleRunStatus as S, type SessionRuleDTO } from '@aw/shared';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { COMMON_COPY, formatDateTimeSeconds } from '../../copy/common.ts';
import { EXCHANGE_COPY, workReason } from '../../copy/continuity.ts';
import { RULES_COPY as C, RUN_STATUS, TRIGGER } from '../../copy/session-rules.ts';
import { useSettings } from '../settings/settings.queries.ts';
import s from './continuity.module.css';
import { checksQuery } from './continuity.queries.ts';
import { openPanel } from './workspace-state.ts';
export function RuleHistory({ rule, runId }: { rule: Pick<SessionRuleDTO, 'id' | 'ownerId'>; runId?: string }) {
  const offline = useSettings()['network.offline'];
  const query = useInfiniteQuery(checksQuery(rule.ownerId, rule.id, runId));
  const runs = query.data?.pages.flatMap((p) => p.items) ?? [];
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  if (query.isPending) return <p className="hint">{COMMON_COPY.loading}</p>;
  if (!runs.length) return <p className="hint">{runId ? C.missingRun : C.emptyHistory}</p>;
  return (
    <div className={s.timeline}>
      {runId && (
        <Button icon="chevLeft" size="sm" onClick={() => openPanel(rule.ownerId, 'rules')}>
          {C.title}
        </Button>
      )}
      {runs.map((r) => (
        <div key={r.id} className={s.entry} data-mine={!!r.report}>
          {runId && <h2 className={s.title}>{r.spec?.title ?? C.unavailable(rule.id)}</h2>}
          <strong>
            {RUN_STATUS[r.status]} · {r.retryOf ? C.retryOf(r.retryOf) : TRIGGER[r.trigger]}
          </strong>
          <p className={s.meta}>
            {C.revision(r.revision)} · {C.due} {formatDateTimeSeconds(r.dueAt)}
          </p>
          <p className={s.meta}>
            {r.startedAt === null
              ? r.status === S.Pending
                ? C.pleaseWait
                : C.notStarted
              : C.start + ' ' + formatDateTimeSeconds(r.startedAt)}
            {r.finishedAt !== null && ' · ' + C.end + ' ' + formatDateTimeSeconds(r.finishedAt)}
          </p>
          {r.missed > 0 && <p className={s.quiet}>{C.missed(r.missed)}</p>}
          {r.observation && <p className={s.text}>{C.proof(r.observation)}</p>}
          {r.observation?.zone && r.spec?.local === 'reminder' && r.report && (
            <p className={s.text}>{r.report.summary}</p>
          )}
          {r.issue && <p className={s.warn}>{C.issue(r.issue)}</p>}
          {!r.issue && r.problem && <p className={s.warn}>{workReason(r.problem)}</p>}
          {r.report && !r.observation && (
            <>
              <p className={s.text}>{r.report.summary}</p>
              <p className={s.text}>
                {C.evidence} · {r.report.evidence}
              </p>
            </>
          )}
          <details>
            <summary className={s.quiet}>
              {r.model} · {r.tokens === null ? C.unmeasured : r.tokens + ' token'}
              {!offline && <> · {EXCHANGE_COPY.reportedCost(r.reportedCostUsd)}</>}
            </summary>
            {r.observation && r.report && !r.spec?.local && (
              <p className={s.text}>
                {r.report.summary} · {r.report.evidence}
              </p>
            )}
            <p className={s.text}>{r.spec?.instruction}</p>
            <span className={s.quiet}>{r.id}</span>
          </details>
        </div>
      ))}
      {query.hasNextPage && (
        <Button size="sm" pending={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
          {C.load}
        </Button>
      )}
    </div>
  );
}
