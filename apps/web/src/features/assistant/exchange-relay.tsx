import { SESSION_MAX_RELAYS, type SessionAccessDTO } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { ErrorState } from '../../components/error-state.tsx';
import { EXCHANGE_COPY as C } from '../../copy/continuity.ts';
import { useSettings } from '../settings/settings.queries.ts';
import s from './continuity.module.css';
import { accessQuery } from './continuity.queries.ts';

function Scope({ item }: { item: SessionAccessDTO }) {
  const offline = useSettings()['network.offline'];
  return (
    <span className={s.text}>
      {[
        item.projectName,
        item.displayName || item.title || C.new,
        item.targetId?.slice(0, 8),
        item.commit.slice(0, 8),
        item.id.slice(0, 6),
      ]
        .filter(Boolean)
        .join(' · ')}
      <span className={s.meta}>
        <span>{C.readCount(item.returnPaths.length, item.returnHistory.length)}</span>
        {!!item.directories?.length && <span>{C.readDirectories(item.directories)}</span>}
        {!!item.returnDirectories?.length && <span>{C.directories(item.returnDirectories)}</span>}
        {!offline && item.costLimitUsd !== undefined && <span>{C.costLimit(item.costLimitUsd)}</span>}
        {!!item.relayGrantIds?.length && <span className={s.warn}>{C.relayFurther(item.relayGrantIds.length)}</span>}
      </span>
    </span>
  );
}
type Selection = { id: string; selected: string[] };
export function RelayOptions({ id, selected, change }: Selection & { change: (ids: string[]) => void }) {
  const query = useQuery(accessQuery(id));
  const options = query.data?.filter((g) => g.available);
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  if (!options?.length) return null;
  const limit = selected.length >= SESSION_MAX_RELAYS;
  return (
    <details className={s.fold}>
      <summary>
        {C.relay} · {C.chosen(selected.length)}
      </summary>
      <p className={s.quiet}>{C.relayHint}</p>
      {options.map((item) => {
        const checked = selected.includes(item.id);
        return (
          <label key={item.id} className={s.check}>
            <input
              type="checkbox"
              checked={checked}
              disabled={limit && !checked}
              onChange={() => change(checked ? selected.filter((k) => k !== item.id) : [...selected, item.id])}
            />
            <Scope item={item} />
          </label>
        );
      })}
      {limit && <p className={s.quiet}>{C.relayLimit(SESSION_MAX_RELAYS)}</p>}
    </details>
  );
}
export function RelayPreview({ id, selected }: Selection) {
  const query = useQuery(accessQuery(id));
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  if (!query.data) return null;
  return (
    <div className={s.stack}>
      <strong>{C.relayScope}</strong>
      {selected.map((key) => {
        const item = query.data.find((g) => g.id === key && g.available);
        return item ? (
          <Scope key={key} item={item} />
        ) : (
          <span key={key} className={s.warn}>
            {C.relayUnavailable}
          </span>
        );
      })}
    </div>
  );
}
