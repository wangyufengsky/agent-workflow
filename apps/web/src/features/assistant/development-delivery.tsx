import {
  type AssistantWorkspaceDTO,
  type DevelopmentDelivery,
  developmentDeliverySchema,
  type WorkspaceChanges,
} from '@aw/shared';
import { useState } from 'react';
import { DIRECT_COPY as C, DEVELOPMENT_COPY } from '../../copy/development.ts';

import { offManagedBranch } from './workspace-state.ts';

export function useDelivery(
  workspace: AssistantWorkspaceDTO | undefined,
  status: WorkspaceChanges | undefined,
  initial: DevelopmentDelivery['mode'] = 'local',
) {
  const [mode, setMode] = useState<string>(initial);
  const [target, setTarget] = useState<string>();
  const merge = mode === 'merge' || mode === 'mergePush';
  const branch = status?.branch;
  const destination = target ?? '';
  const same = merge && !!branch && destination.trim() === branch;
  const value = developmentDeliverySchema.safeParse(merge ? { mode, target: destination } : { mode });
  const reason =
    workspace && offManagedBranch(workspace, branch)
      ? DEVELOPMENT_COPY.backToBranch(workspace.branch)
      : !workspace || !status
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
    request:
      !reason && workspace && status && value.success
        ? {
            delivery: value.data,
            deliverySource: { workspaceId: workspace.id, branch: status.branch, commit: status.commit },
          }
        : undefined,
    fields: (
      <>
        <label className="field">
          {C.delivery}
          <select className="select" value={mode} onChange={(e) => setMode(e.target.value)}>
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
          {!reason && branch !== undefined && value.success && (
            <strong>
              {C.route} · {C.deliveryPath(value.data.mode, branch ?? DEVELOPMENT_COPY.detached, destination.trim())}
            </strong>
          )}
          {status?.commit && (
            <span className="hint">
              {DEVELOPMENT_COPY.head} <code title={status.commit}>{status.commit.slice(0, 10)}</code>
            </span>
          )}
          <span className="hint">{reason ?? C.once}</span>
        </div>
      </>
    ),
  };
}
