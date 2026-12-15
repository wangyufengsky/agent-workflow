import type { ContextDetailDTO, SummaryAudit, SummaryManagement } from '@aw/shared';
import { formatDateTime } from '../../copy/common.ts';
import { SUMMARY_COPY as C, summaryReason } from '../../copy/summary.ts';
import { useSettings } from '../settings/settings.queries.ts';
import styles from './context.module.css';
import { CurrentWork } from './current-work.tsx';
import { SummarySource } from './summary-source.tsx';

const fmt = (n: number | null) => (n === null ? C.measured : n.toLocaleString());
function Audit({ event, anchor }: { event: SummaryAudit; anchor?: string | undefined }) {
  const offline = useSettings()['network.offline'];
  const usage =
    event.status === 'generated' ||
    event.status === 'generating' ||
    event.status === 'failed' ||
    event.inputTokens !== null ||
    event.outputTokens !== null;
  const before = event.before,
    after = event.after;
  return (
    <details>
      <summary>
        <span>{C.status[event.status]}</span>
        {event.reason && <> · {summaryReason(event.reason)}</>}
        <small className={styles.stamp}>{formatDateTime(event.at)}</small>
      </summary>
      <div>
        {event.status === 'native' && C.native + ' · '}
        {event.model ?? C.unknown}
      </div>
      {event.last && (
        <small>
          {C.range} · {event.first === event.last ? event.last : [event.first, event.last].filter(Boolean).join(' → ')}
        </small>
      )}
      {event.status === 'generated' && event.last !== anchor && <p>{C.expired}</p>}
      {event.status === 'applied' && before !== null && after !== null && (
        <p>
          {C.budget} · {fmt(before)} → {fmt(after)} tokens
        </p>
      )}
      <dl>
        {event.elapsedMs !== null && (
          <div>
            <dt>{C.duration}</dt>
            <dd>{C.time(event.elapsedMs)}</dd>
          </div>
        )}
        {usage && event.reason !== 'manual' && event.reason !== 'overflow' && (
          <>
            <div>
              <dt>{C.amount}</dt>
              <dd>
                {fmt(event.inputTokens)} / {fmt(event.outputTokens)}
              </dd>
            </div>
            <div>
              <dt>{C.cache}</dt>
              <dd>
                {fmt(event.cacheRead ?? null)} / {fmt(event.cacheWrite ?? null)}
              </dd>
            </div>
            {!offline && (
              <div>
                <dt>{C.cost}</dt>
                <dd>
                  {event.cost === null
                    ? C.measured
                    : '$' + event.cost.toLocaleString('en-US', { maximumFractionDigits: 9 })}
                </dd>
              </div>
            )}
          </>
        )}
      </dl>
    </details>
  );
}

export function SummaryHistory({
  id,
  data,
  management: m,
}: {
  id: string;
  data: ContextDetailDTO;
  management: SummaryManagement;
}) {
  const { events, references } = m;
  const latest = events.find((r) => r.status === 'applied');
  const keys = new Map<string, number>();
  const unique = (key: string) => {
    const n = keys.get(key) ?? 0;
    keys.set(key, n + 1);
    return key + '/' + n;
  };
  return (
    <>
      <section>
        <h3>{C.resume}</h3>
        <p className={styles.meta}>{m.enabled ? C.manager + ' · ' + (m.preference ?? C.follow) : C.disabled}</p>
        {m.enabled && (
          <p>
            {data.budget ? (m.applied ? C.lastApplied : C.notApplied) : C.noReceipt}
            {m.applied && latest?.last && (
              <>
                <br />
                <small>
                  {latest.model} · {latest.last}
                </small>
              </>
            )}
          </p>
        )}
        <CurrentWork id={id} />
      </section>
      <section>
        <h3>{C.history}</h3>
        {references.length > 0 && (
          <div>
            <h4>{C.latest}</h4>
            <small>
              {m.model} · {data.summary && formatDateTime(data.summary.updatedAt)}
              {(!m.applied || latest?.last !== data.summary?.uptoMessageId) && ' · ' + C.pending}
            </small>
            <p className={styles.meta}>{C.evidence}</p>
            <ol className={styles.references}>
              {references.map((r) => (
                <SummarySource
                  key={unique(r.messageId + '/' + r.partId + '/' + r.offset + '/' + r.kind)}
                  id={id}
                  citation={r}
                />
              ))}
            </ol>
          </div>
        )}
        {m.legacy && data.summary && (
          <details>
            <summary>{C.legacy}</summary>
            <pre>{data.summary.summaryText}</pre>
          </details>
        )}
        {!events.length && <p>{C.noEvents}</p>}
        {events.map((e) => (
          <Audit key={unique(e.at + '/' + e.status + '/' + e.last)} event={e} anchor={data.summary?.uptoMessageId} />
        ))}
      </section>
    </>
  );
}
