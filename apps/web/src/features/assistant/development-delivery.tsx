import { type DevelopmentDelivery, developmentDeliverySchema } from '@aw/shared';
import { useState } from 'react';
import { DIRECT_COPY as C, DEVELOPMENT_COPY } from '../../copy/development.ts';

export function useDelivery(
  branch: string | null | undefined,
  base: string | null,
  initial: DevelopmentDelivery['mode'] = 'local',
) {
  const [mode, setMode] = useState(initial);
  const [target, setTarget] = useState<string>();
  const merge = mode === 'merge' || mode === 'mergePush';
  const destination = target ?? (branch === base ? '' : (base ?? ''));
  const same = merge && !!branch && destination.trim() === branch;
  const value = developmentDeliverySchema.safeParse(merge ? { mode, target: destination } : { mode });
  const reason =
    mode !== 'local' && branch === undefined
      ? C.unknownBranch
      : !branch && (merge || mode === 'push')
        ? C.needBranch
        : same
          ? C.sameBranch
          : !value.success
            ? C.validTarget
            : undefined;
  return {
    reset() {
      setMode(initial);
      setTarget(undefined);
    },
    value: reason ? undefined : value.data,
    fields: (
      <>
        <label className="field">
          {C.delivery}
          <select
            className="select"
            value={mode}
            onChange={(e) => setMode(e.target.value as DevelopmentDelivery['mode'])}
          >
            {Object.entries(C.options).map(([id, label]) => (
              <option key={id} value={id} disabled={initial === 'commit' && id === 'local'}>
                {label}
              </option>
            ))}
          </select>
        </label>
        {merge && (
          <label className="field">
            {C.target}
            <input className="input" value={destination} onChange={(e) => setTarget(e.target.value)} />
          </label>
        )}
        <div className="col" aria-live="polite">
          {!reason && branch !== undefined && (
            <strong>
              {C.route} · {C.deliveryPath(mode, branch ?? DEVELOPMENT_COPY.detached, destination.trim())}
            </strong>
          )}
          <span className="hint">{reason ?? C.once}</span>
        </div>
      </>
    ),
  };
}
