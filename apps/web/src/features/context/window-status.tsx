import type { ContextBudgetSnapshot, ContextDetailDTO } from '@aw/shared';
import { SOFT_BUDGET_RATIO } from '@aw/shared/context';
import { formatDateTimeSeconds } from '../../copy/common.ts';
import { CONTEXT_COPY as C } from '../../copy/context.ts';
import { WINDOW_COPY as W } from '../../copy/context-window.ts';
import s from './context.module.css';

const fmt = (n: number | null | undefined) => (n == null ? W.unavailable : n.toLocaleString('zh-CN'));

function LastRequest({ data }: { data: ContextDetailDTO }) {
  const sent = data.lastSent;
  const w = sent?.window;
  const amount = data.measuredInput ?? sent?.after;
  const limit = sent?.limit;
  const ratio = limit && amount != null ? amount / limit : null;
  return (
    <section>
      <h3>{W.sent}</h3>
      {sent && w && amount != null ? (
        <>
          <div className={s.amount}>
            {fmt(amount)}{' '}
            <small>
              / {fmt(limit)} tokens · {W.remaining} {limit ? fmt(Math.max(0, limit - amount)) : C.unknown}
            </small>
          </div>
          {ratio !== null && (
            <div className={s.track} aria-hidden="true">
              <span style={{ width: Math.min(100, 100 * ratio) + '%' }} />
              <i />
            </div>
          )}
          <div>
            {data.measuredInput === null ? W.estimated : W.measured} · {sent.model}
            {w.sentAt != null && ' · ' + formatDateTimeSeconds(w.sentAt)}
          </div>
          <small>
            {w.requestId}
            {w.httpStatus && w.httpStatus >= 400 && ' · ' + W.response(w.httpStatus)}
          </small>
          <dl>
            <div>
              <dt>{W.measured}</dt>
              <dd>{fmt(data.measuredInput)}</dd>
            </div>
            <div>
              <dt>{W.cached}</dt>
              <dd>{fmt(data.cacheRead)}</dd>
            </div>
            <div>
              <dt>{W.estimated}</dt>
              <dd>{fmt(sent.after)}</dd>
            </div>
          </dl>
        </>
      ) : (
        <p>{W.none}</p>
      )}
    </section>
  );
}

function Estimate({ budget: b }: { budget: ContextBudgetSnapshot }) {
  const w = b.window;
  if (!w) return null;
  const groups = w.toolGroups;
  const total = b.after + w.margin;
  const parts = [
    b.systemTokens,
    b.toolTokens + b.externalTokens,
    b.dialogueTokens,
    b.toolOutputTokens,
    b.summaryTokens,
    b.mediaTokens,
    b.otherTokens ?? 0,
  ];
  const largest = W.input[parts.indexOf(Math.max(...parts))] ?? C.unknown;
  const reduction = b.limit ? Math.max(0, total - Math.ceil(SOFT_BUDGET_RATIO * b.limit) + 1) : 0;
  return (
    <section>
      <h3>
        {W.budget} · {W.status[w.delivery ?? 'prepared']}
      </h3>
      <div className={s.amount}>
        {fmt(b.before)} → {fmt(b.after)} <small>tokens</small>
      </div>
      <small>
        {w.requestId} · {b.model} · {W.trigger[w.band]}
      </small>
      <dl>
        <div>
          <dt>{W.guard}</dt>
          <dd>+{fmt(w.margin)}</dd>
        </div>
        <div>
          <dt>{W.sum}</dt>
          <dd>{fmt(total)}</dd>
        </div>
        <div>
          <dt>{W.target}</dt>
          <dd>{b.limit ? '≤ ' + fmt(w.target) : C.unknown}</dd>
        </div>
        <div>
          <dt>{W.limit}</dt>
          <dd>{fmt(b.limit)}</dd>
        </div>
        <div>
          <dt>{C.reserve}</dt>
          <dd>{fmt(b.outputReserve)}</dd>
        </div>
        <div>
          <dt>{C.ratio}</dt>
          <dd>
            {b.bytesPerToken} · {b.calibrated ? C.calibrated : C.initial}
          </dd>
        </div>
      </dl>
      {!!w.stepReserve && total > w.target && <p>{W.floor(fmt(total - w.target), fmt(w.stepReserve), largest)}</p>}
      {b.blocked && (
        <div className={s.alert} role="status">
          {!b.limit ? (
            W.unknown
          ) : w.reason === 'next_step' ? (
            <>
              {W.noRoom} {W.reduce}
            </>
          ) : w.reason === 'no_progress' ? (
            W.check
          ) : w.reason === 'not_smaller' ? (
            W.interrupted
          ) : (
            <>
              {W.over(fmt(reduction), largest)} {W.reduce}
            </>
          )}
        </div>
      )}
      <small>{W.line}</small>
      <h4>{C.breakdown}</h4>
      {w.retained && <p>{W.retained(w.retained)}</p>}
      <div className={s.stack} aria-hidden="true">
        {parts.map((n, i) => (
          <span key={W.input[i]} style={{ flexGrow: n }} />
        ))}
      </div>
      <dl>
        {parts.map((n, i) => (
          <div key={W.input[i]}>
            <dt>{W.input[i]}</dt>
            <dd>{fmt(n)}</dd>
          </div>
        ))}
      </dl>
      <div>
        {W.tools} {fmt(w.toolCountBefore)} → {fmt(w.toolCount)} · {W.cost} {fmt(w.toolTokensBefore)} → {fmt(parts[1])}
      </div>
      <small>
        {W.noDouble} {W.measure}
      </small>
      {groups && (
        <details>
          <summary>{W.definitions}</summary>
          <small>{W.sizesNote}</small>
          {(['native', 'aw', 'other'] as const).map((source) => (
            <div key={source}>
              <h4>{W.sources[source]}</h4>
              <dl>
                {(['count', 'bytes', 'largest'] as const).map((metric) => (
                  <div key={metric}>
                    <dt>{W.sizes[metric]}</dt>
                    <dd>
                      {fmt(groups.before[source][metric])} → {fmt(groups.after[source][metric])}
                    </dd>
                  </div>
                ))}
              </dl>
            </div>
          ))}
        </details>
      )}
    </section>
  );
}

export function WindowStatus({ data }: { data: ContextDetailDTO }) {
  const b = data.budget;
  const w = b?.window;
  const state = data.management?.checkpoint;
  const active = w?.delivery === 'sent' && w.generation > 0;
  const stage = state?.stage ?? (b?.blocked ? 'blocked' : active ? 'applied' : undefined);
  const warning =
    stage === 'blocked' ||
    stage === 'invalidated' ||
    w?.mode === 'degraded' ||
    (!!w?.httpStatus && w.httpStatus >= 400);
  const label =
    (stage === 'applied' || (!stage && w?.delivery === 'sent')) && w?.mode === 'degraded'
      ? W.degraded
      : stage
        ? W.stage[stage]
        : w?.delivery === 'prepared'
          ? W.invalid
          : W.safe;
  return (
    <>
      <section>
        <h3>
          {W.title}{' '}
          <span className={warning ? s.warning : s.badge} role="status">
            {label}
          </span>
        </h3>
        {stage === 'invalidated' && <p>{W.changed}</p>}
        {state?.reason === 'no_new_history' && <p>{W.empty}</p>}
        {w?.mode === 'minimal' && <p>{W.strict}</p>}
        {w && w.noProgress >= 3 && (
          <div className={s.alert}>
            {W.stalled(w.noProgress)} · {w.lastAction}
            {w.recovered && ' · ' + W.recovery}
            <div>
              {W.progress(Math.max(w.writes, state?.writes ?? 0), state?.unknown ?? 0)} {W.check}
            </div>
          </div>
        )}
        {(state || w) && (
          <div>
            {W.program}
            {data.management?.applied && ' · ' + W.enhanced} ·{' '}
            {w?.recall && stage !== 'invalidated' ? W.recall : W.noRecall}
            <div>
              {W.history} {fmt(state?.through ?? w?.covered)} / {fmt(state?.through ?? w?.eligible)} ·{' '}
              {W.seen(state?.parts ?? w?.parts ?? 0)}
            </div>
            {(state?.first || w?.first) && (
              <small>
                {state?.first ?? w?.first} → {state?.last ?? w?.last}
              </small>
            )}
            {w?.tail && (!state || state.generation === w.generation) && (
              <small className={s.stamp}>
                {W.tail} · {w.tail}
              </small>
            )}
          </div>
        )}
      </section>
      <LastRequest data={data} />
      {b && <Estimate budget={b} />}
    </>
  );
}
