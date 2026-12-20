import {
  deleteManagedMcpServerOp,
  ExternalMcpTransport,
  listExternalMcpOp,
  listManagedMcpServersOp,
  type ManagedMcpServerDTO,
  OPENCODE_MCP_DOCS_URL,
  STATUS_TONE,
  StatusTone,
  type TestManagedMcpServerResponse,
  testManagedMcpServerOp,
  updateManagedMcpServerOp,
} from '@aw/shared';
import { queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { queryKeys } from '../../api/query-keys.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { ExternalLink } from '../../components/external-link.tsx';
import { StatusBadge } from '../../components/status-badge.tsx';
import { ASSISTANT_SETTINGS_COPY as C } from '../../copy/assistant.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { useRestartRuntime } from '../runtime/runtime.queries.ts';
import styles from './external-mcp.module.css';
import { ManagedMcpDialog } from './managed-mcp-dialog.tsx';

/** Read again when the runtime changes (server-events.ts): opencode connects them when it starts. */
const externalMcpQuery = queryOptions({
  queryKey: queryKeys.externalMcp,
  queryFn: async () => (await callOperation(listExternalMcpOp, {})).items,
});

const managedMcpQuery = queryOptions({
  queryKey: queryKeys.managedMcpServers,
  queryFn: async () => (await callOperation(listManagedMcpServersOp, {})).items,
});

/** App-managed external MCP servers + live status of opencode-configured MCP servers. */
export function ExternalMcp() {
  const client = useQueryClient();
  const servers = useQuery(externalMcpQuery);
  const managed = useQuery(managedMcpQuery);
  const restart = useRestartRuntime();

  const [editing, setEditing] = useState<ManagedMcpServerDTO | null>();
  const [deleting, setDeleting] = useState<ManagedMcpServerDTO>();
  const [needsRestart, setNeedsRestart] = useState(false);
  const [testResults, setTestResults] = useState<Record<string, TestManagedMcpServerResponse>>({});
  const [testErrors, setTestErrors] = useState<Record<string, unknown>>({});
  const [testingId, setTestingId] = useState<string>();

  const toggle = useMutation({
    mutationFn: (item: ManagedMcpServerDTO) =>
      callOperation(updateManagedMcpServerOp, { id: item.id, enabled: !item.enabled }),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: queryKeys.managedMcpServers });
      setNeedsRestart(true);
    },
  });

  const remove = useMutation({
    mutationFn: (id: string) => callOperation(deleteManagedMcpServerOp, { id }),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: queryKeys.managedMcpServers });
      setDeleting(undefined);
      setNeedsRestart(true);
    },
  });

  const testServer = useMutation({
    mutationFn: async (id: string) => {
      setTestingId(id);
      return callOperation(testManagedMcpServerOp, { id });
    },
    onSuccess: (data, id) => {
      setTestResults((prev) => ({ ...prev, [id]: data }));
      setTestErrors((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
    },
    onError: (err, id) => {
      setTestErrors((prev) => ({ ...prev, [id]: err }));
    },
    onSettled: () => setTestingId(undefined),
  });

  return (
    <div className="field">
      <div className={styles.header}>
        <span className="label">{C.managedMcpTitle}</span>
        <Button size="sm" variant="primary" icon="plus" onClick={() => setEditing(null)}>
          {C.managedMcpAdd}
        </Button>
      </div>
      <p className="hint">{C.managedMcpHint}</p>

      {needsRestart && (
        <div className={styles.notice} role="status">
          <span className="hint">{C.managedMcpRestartNotice}</span>
          <Button
            size="sm"
            variant="primary"
            pending={restart.isPending}
            onClick={() =>
              restart.mutate(undefined, {
                onSuccess: () => setNeedsRestart(false),
              })
            }
          >
            {restart.isPending ? C.managedMcpRestarting : C.managedMcpRestartNow}
          </Button>
        </div>
      )}

      {managed.isPending && <p className="hint">{COMMON_COPY.loading}</p>}
      {managed.isError && <ErrorState error={managed.error} onRetry={() => void managed.refetch()} />}
      {managed.data !== undefined &&
        (managed.data.length === 0 ? (
          <p className="hint">{C.managedMcpEmpty}</p>
        ) : (
          <ul className={`col ${styles.list}`} aria-label={C.managedMcpTitle}>
            {managed.data.map((item) => {
              const tested = testResults[item.id];
              const testError = testErrors[item.id];
              const isTesting = testingId === item.id && testServer.isPending;
              return (
                <li key={item.id} className={styles.card}>
                  <div className={styles.cardTop}>
                    <div className="row">
                      <strong className="mono">{item.name}</strong>
                      <StatusBadge
                        tone={item.enabled ? StatusTone.Ok : StatusTone.Idle}
                        label={item.enabled ? C.managedMcpEnabled : C.managedMcpDisabled}
                      />
                      <span className="hint">
                        {item.transport === ExternalMcpTransport.Local
                          ? C.managedMcpTransportLocal
                          : C.managedMcpTransportRemote}
                      </span>
                    </div>
                    <div className={styles.cardActions}>
                      <Button
                        size="sm"
                        variant="ghost"
                        pending={isTesting}
                        disabled={testServer.isPending}
                        onClick={() => testServer.mutate(item.id)}
                      >
                        {isTesting ? C.managedMcpTesting : C.managedMcpTest}
                      </Button>
                      <Button size="sm" variant="ghost" disabled={toggle.isPending} onClick={() => toggle.mutate(item)}>
                        {item.enabled ? C.managedMcpDisableAction : C.managedMcpEnabled}
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setEditing(item)}>
                        {C.managedMcpEditAction}
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setDeleting(item)}>
                        {C.managedMcpDelete}
                      </Button>
                    </div>
                  </div>
                  <span className="hint mono">
                    {item.transport === ExternalMcpTransport.Local ? (item.command?.join(' ') ?? '') : (item.url ?? '')}
                  </span>
                  {tested !== undefined && (
                    <div className="col">
                      <span className="hint">{C.managedMcpTestOk(tested.tools.length, tested.latencyMs)}</span>
                      {tested.tools.length === 0 ? (
                        <span className="hint">{C.managedMcpNoTools}</span>
                      ) : (
                        <ul className={styles.tools} aria-label={C.managedMcpToolsTitle}>
                          {tested.tools.map((tool) => (
                            <li key={tool.name} className={`mono ${styles.toolChip}`} title={tool.description ?? ''}>
                              {tool.name}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                  {testError !== undefined && <ErrorState error={testError} />}
                </li>
              );
            })}
          </ul>
        ))}
      {toggle.isError && <ErrorState error={toggle.error} />}

      <div className={`col ${styles.divider}`}>
        <span className="label">{C.externalMcp}</span>
        <p className="hint">{C.externalMcpHint}</p>
        {servers.isPending && <p className="hint">{COMMON_COPY.loading}</p>}
        {servers.isError && <ErrorState error={servers.error} onRetry={() => void servers.refetch()} />}
        {servers.data !== undefined &&
          (servers.data.length === 0 ? (
            <p className="hint">{C.externalMcpNone}</p>
          ) : (
            <ul className={`col ${styles.list}`} aria-label={C.externalMcp}>
              {servers.data.map((server) => (
                <li key={server.name} className="col">
                  <span className="row">
                    <span className="grow mono">{server.name}</span>
                    <StatusBadge
                      tone={STATUS_TONE.externalMcp[server.status]}
                      label={C.externalMcpStatus[server.status]}
                    />
                  </span>
                  {server.error !== null && <span className="hint">{server.error}</span>}
                </li>
              ))}
            </ul>
          ))}
        <p className="hint">
          {C.externalMcpHowTo}{' '}
          <ExternalLink href={OPENCODE_MCP_DOCS_URL}>
            <span className="link">{C.externalMcpDocs}</span>
          </ExternalLink>
        </p>
      </div>

      {editing !== undefined && (
        <ManagedMcpDialog
          server={editing}
          onClose={() => setEditing(undefined)}
          onSaved={() => {
            setEditing(undefined);
            setNeedsRestart(true);
          }}
        />
      )}
      {deleting !== undefined && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setDeleting(undefined);
          }}
          title={C.managedMcpDelete}
          description={C.managedMcpDeleteConfirm(deleting.name)}
          footer={
            <>
              <Button onClick={() => setDeleting(undefined)} disabled={remove.isPending}>
                {COMMON_COPY.cancel}
              </Button>
              <Button variant="danger" pending={remove.isPending} onClick={() => remove.mutate(deleting.id)}>
                {C.managedMcpDelete}
              </Button>
            </>
          }
        >
          {remove.isError && <ErrorState error={remove.error} />}
        </Dialog>
      )}
    </div>
  );
}
