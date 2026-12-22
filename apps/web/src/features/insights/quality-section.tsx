import { InsightsDrill, type InsightsSummaryDTO } from '@aw/shared';
import { INSIGHTS_COPY as C, failureName, formatAverage, formatDuration, formatPercent } from '../../copy/insights.ts';
import { type Drill, failureKey } from './drill.ts';
import styles from './insights.module.css';
import { StatCard } from './stat-card.tsx';

const ENDED = [
  [InsightsDrill.Completed, C.endedCompleted],
  [InsightsDrill.Cancelled, C.endedCancelled],
  [InsightsDrill.Failed, C.endedFailed],
] as const;

/** Quality of the tasks that ended in the period (19 §2.4); each figure opens the tasks behind it. */
export function QualitySection({ summary, onDrill }: { summary: InsightsSummaryDTO; onDrill: Drill }) {
  const q = summary.quality;
  const ended = q.ended.completed + q.ended.cancelled + q.ended.failed;
  const maxReason = Math.max(1, ...q.failureReasons.map((r) => r.count));
  const open = (drill: InsightsDrill) => (ended === 0 ? undefined : () => onDrill(drill, null));
  const drillable = (drill: InsightsDrill) => {
    const onOpen = open(drill);
    return onOpen === undefined ? {} : { onOpen };
  };
  return (
    <section className="section">
      <div className="section-head">
        <h2 className="section-title">{C.qualityTitle}</h2>
        <span className="hint">{ended === 0 ? C.noEnded : C.qualityLede}</span>
      </div>
      <div className={styles.qualityGrid} data-testid="insights-quality">
        <StatCard
          label={C.completionRate}
          value={formatPercent(q.completionRate)}
          icon="check"
          tone="ok"
          sub={
            <span className={styles.endedLinks}>
              {ENDED.map(([drill, label]) => (
                <button
                  key={drill}
                  type="button"
                  className={styles.endedChip}
                  disabled={q.ended[drill] === 0}
                  onClick={() => onDrill(drill, null)}
                >
                  {label(q.ended[drill])}
                </button>
              ))}
            </span>
          }
        />
        <StatCard
          label={C.firstPassRate}
          value={formatPercent(q.firstPassRate)}
          icon="target"
          tone="accent"
          sub={C.firstPassCounts(q.firstPassNodes, q.doneNodes)}
          {...drillable(InsightsDrill.FirstPassMissed)}
        />
        <StatCard
          label={C.avgRetries}
          value={formatAverage(q.avgRetries)}
          icon="refresh"
          tone="warn"
          sub={C.retryCounts(q.retries, q.finishedNodes)}
          {...drillable(InsightsDrill.Retried)}
        />
        <StatCard
          label={C.avgInterruptions}
          value={formatAverage(q.avgInterruptions)}
          icon="inbox"
          tone="wait"
          sub={C.interruptionCounts(q.interruptions)}
          {...drillable(InsightsDrill.Interrupted)}
        />
        <StatCard
          label={C.reviewDuration}
          value={formatDuration(q.reviewDurationMedianMs)}
          icon="clock"
          tone="done"
          sub={C.reviewDurationHint}
          {...drillable(InsightsDrill.ReviewDuration)}
        />
      </div>
      <div className={`${styles.surfaceCard} ${styles.failures}`}>
        <div className="card-head">
          <h3 className="section-title grow">{C.failuresTitle}</h3>
          {q.failureReasons.length > 0 && (
            <span className={styles.countChip}>{C.times(q.failureReasons.reduce((sum, r) => sum + r.count, 0))}</span>
          )}
        </div>
        <div className="card-body">
          {q.failureReasons.length === 0 ? (
            <p className="hint">{C.noFailures}</p>
          ) : (
            <ul className={styles.reasons}>
              {q.failureReasons.map((reason) => (
                <li key={failureKey(reason)} className={styles.reasonRow}>
                  <button
                    type="button"
                    className={styles.link}
                    onClick={() => onDrill(InsightsDrill.Failure, failureKey(reason))}
                  >
                    {failureName(reason)}
                  </button>
                  <span className={styles.reasonTrack} aria-hidden="true">
                    <i style={{ width: `${(reason.count / maxReason) * 100}%` }} />
                  </span>
                  <span className={styles.reasonCount}>{C.times(reason.count)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </section>
  );
}
