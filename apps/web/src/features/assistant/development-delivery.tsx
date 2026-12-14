import { type DevelopmentDelivery, developmentDeliverySchema } from '@aw/shared';
import { useState } from 'react';
import { DIRECT_COPY as C } from '../../copy/development.ts';

export function useDelivery(
  branch: string | null,
  base: string | null,
  initial: DevelopmentDelivery['mode'] = 'local',
) {
  const [mode, setMode] = useState(initial);
  const [target, setTarget] = useState<string>();
  const merge = mode === 'merge' || mode === 'mergePush';
  const destination = target ?? (branch === base ? '' : (base ?? ''));
  const same = merge && !!branch && destination.trim() === branch;
  const value = developmentDeliverySchema.safeParse(merge ? { mode, target: destination } : { mode });
  return {
    value: same ? undefined : value.data,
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
        <span className="hint">{same ? C.sameBranch : C.once}</span>
      </>
    ),
  };
}
