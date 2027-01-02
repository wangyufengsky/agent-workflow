import { discoverSshConfigOp, importSshConfigOp, type SshConfigCandidate, type SshServerDTO } from '@aw/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { COMMON_COPY } from '../../copy/common.ts';
import { SSH_COPY as C } from '../../copy/ssh.ts';
import s from './servers.module.css';
import { serversQuery } from './servers.queries.ts';

function isDisabled(item: SshConfigCandidate) {
  return item.alreadySaved || item.unsupportedReason !== null;
}

export function ImportSshConfigDialog({
  close,
  imported,
}: {
  close: () => void;
  imported: (items: SshServerDTO[]) => void;
}) {
  const client = useQueryClient();
  const discovery = useQuery({
    queryKey: ['ssh', 'config-candidates'],
    queryFn: () => callOperation(discoverSshConfigOp, {}),
    staleTime: 0,
  });
  const [selected, setSelected] = useState<string[]>([]);
  const [environment, setEnvironment] = useState('');
  const items = discovery.data?.items ?? [];

  function toggle(alias: string) {
    setSelected((prev) => {
      if (prev.includes(alias)) return prev.filter((item) => item !== alias);
      const next = new Set([...prev, alias]);
      let cursor = items.find((item) => item.alias === alias)?.proxyJump;
      while (cursor) {
        const hop = items.find((item) => item.alias === cursor);
        if (!hop || isDisabled(hop) || next.has(hop.alias)) break;
        next.add(hop.alias);
        cursor = hop.proxyJump;
      }
      return [...next];
    });
  }

  const run = useMutation({
    mutationFn: () => callOperation(importSshConfigOp, { aliases: selected, environment, projectIds: [] }),
    onSuccess: async (result) => {
      await client.invalidateQueries({ queryKey: serversQuery.queryKey });
      imported(result.items);
    },
  });

  return (
    <Dialog
      open
      title={C.importTitle}
      onOpenChange={(open) => {
        if (!open && !run.isPending) close();
      }}
      footer={
        <div className={s.actions}>
          <Button size="sm" disabled={run.isPending} onClick={close}>
            {COMMON_COPY.cancel}
          </Button>
          <Button
            size="sm"
            variant="primary"
            pending={run.isPending}
            disabled={selected.length === 0}
            onClick={() => run.mutate()}
          >
            {C.importButton(selected.length)}
          </Button>
        </div>
      }
    >
      <div className={s.form}>
        {discovery.isPending && <span role="status">{COMMON_COPY.loading}</span>}
        {discovery.error && <ErrorState error={discovery.error} onRetry={() => void discovery.refetch()} />}
        {discovery.data && !discovery.data.exists && (
          <p className="hint">{C.importMissing(discovery.data.configPath)}</p>
        )}
        {discovery.data?.exists && items.length === 0 && <p className="hint">{C.importEmpty}</p>}
        {items.length > 0 && (
          <>
            <label className="field">
              <span className="label">{C.importEnvHint}</span>
              <input
                className="input"
                value={environment}
                onChange={(e) => setEnvironment(e.target.value)}
                placeholder="SIT / DEV"
              />
            </label>
            <div className={s.list}>
              {items.map((item) => {
                const disabled = isDisabled(item);
                return (
                  <label key={item.alias} className={s.line}>
                    <input
                      type="checkbox"
                      disabled={disabled || run.isPending}
                      checked={selected.includes(item.alias)}
                      onChange={() => toggle(item.alias)}
                    />
                    <strong>{item.alias}</strong>
                    <span className="mono">{C.account(item)}</span>
                    {item.proxyJump && <span className="hint">{C.importJumpHint(item.proxyJump)}</span>}
                    {item.alreadySaved && <span className={s.badge}>{C.importSaved}</span>}
                    {item.unsupportedReason && (
                      <span className="hint">{C.importUnsupported[item.unsupportedReason]}</span>
                    )}
                  </label>
                );
              })}
            </div>
          </>
        )}
        {run.error && <ErrorState error={run.error} />}
      </div>
    </Dialog>
  );
}
