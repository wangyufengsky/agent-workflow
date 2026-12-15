import { revokeSessionAccessOp } from '@aw/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { COMMON_COPY } from '../../copy/common.ts';
import { EXCHANGE_COPY as C } from '../../copy/continuity.ts';
import { useSettings } from '../settings/settings.queries.ts';
import s from './continuity.module.css';
import { accessQuery, refreshContinuity } from './continuity.queries.ts';
import { RelayPreview } from './exchange-relay.tsx';
export function ContactAccess({ id }: { id: string }) {
  const offline = useSettings()['network.offline'];
  const query = useQuery(accessQuery(id));
  const client = useQueryClient();
  const [grantId, select] = useState<string>();
  const revoke = useMutation({
    mutationFn: (grantId: string) => callOperation(revokeSessionAccessOp, { id, grantId }),
    onSuccess: () => {
      select(undefined);
      return refreshContinuity(client, id);
    },
  });
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  if (!query.data?.length) return null;
  return (
    <details className={s.fold}>
      <summary>
        {C.grants} · {query.data.length}
      </summary>
      {query.data.map((row) => (
        <div key={row.id} className={s.pick}>
          <strong>{row.displayName || row.title || C.new}</strong>
          <p className={s.quiet}>{C.origin(row.projectName, row.branch, row.commit)}</p>
          <p className={s.text}>{[...row.returnPaths, ...row.returnHistory.map(C.messageSeq)].join(' · ')}</p>
          {!!row.directories?.length && <p>{C.readDirectories(row.directories)}</p>}
          {!!row.returnDirectories?.length && <p>{C.directories(row.returnDirectories)}</p>}
          {!offline && row.costLimitUsd !== undefined && <p className={s.quiet}>{C.costLimit(row.costLimitUsd)}</p>}
          {row.available && row.targetId && !!row.relayGrantIds?.length && (
            <RelayPreview id={row.targetId} selected={row.relayGrantIds} />
          )}
          {!row.available && <p className={s.warn}>{C.selectAgain}</p>}
          <Button size="sm" variant="ghost" onClick={() => select(row.id)}>
            {C.revoke}
          </Button>
        </div>
      ))}
      {grantId && (
        <Dialog
          open
          onOpenChange={() => select(undefined)}
          title={C.revoke}
          description={C.revokeBody}
          footer={
            <>
              <Button onClick={() => select(undefined)}>{COMMON_COPY.cancel}</Button>
              <Button variant="danger" pending={revoke.isPending} onClick={() => revoke.mutate(grantId)}>
                {C.revoke}
              </Button>
            </>
          }
        >
          {revoke.isError && <ErrorState error={revoke.error} />}
        </Dialog>
      )}
    </details>
  );
}
