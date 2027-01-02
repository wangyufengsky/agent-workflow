import {
  API_PREFIX,
  isProductionSshEnvironment,
  SshActivityKind as Kind,
  SSH_RECENT_CHARS,
  type SshPersonalTransfer,
  type SshRecord,
  type SshRef,
  type SshServerDTO,
  type SshShared,
  sshActive,
  sshFrameSchema,
  sshTransfer,
  transferSshOp,
} from '@aw/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { apiToken, callOperation } from '../../api/client.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { SSH_COPY as C } from '../../copy/ssh.ts';
import { TERMINAL_COPY as T } from '../../copy/terminal.ts';
import { type ServerPanel, serverPanel, showServer } from '../assistant/workspace-state.ts';
import s from './command.module.css';
import { CommandOutput } from './command-output.tsx';
import { ConnectServer } from './connection-dialog.tsx';
import { FilePanel } from './file-panel.tsx';
import { PersonalTerminal } from './personal-terminal.tsx';
import { RemoteEditor } from './remote-editor.tsx';
import { useRemoteFiles } from './remote-files.ts';
import { selectionQuery } from './servers.queries.ts';
import { SharedTerminal } from './shared-terminal.tsx';
import { Transfer } from './transfer.tsx';

/** 短命令也可从首帧恢复，切页只释放订阅。输出不进入全局状态。 */
function useOutput(serverId: string, conversationId?: string) {
  const [records, set] = useState<SshRecord[]>([]);
  const [lost, report] = useState(false);
  const [retry, refresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const data = new Map<string, SshRecord>();
    let render = 0;
    const read = async () => {
      const path = conversationId
        ? `conversations/${conversationId}/servers/${serverId}`
        : `servers/${serverId}/transfers`;
      const res = await fetch(`${API_PREFIX}/ssh/${path}/output`, {
        headers: { Authorization: `Bearer ${apiToken()}` },
        signal,
      });
      if (!res.ok || !res.body) throw new Error('SSH output is not available');
      const stream = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let rest = '';
      for (;;) {
        const { done, value } = await stream.read();
        if (done || signal.aborted) return;
        const lines = (rest + value).split('\n');
        rest = lines.pop() ?? '';
        for (const line of lines) {
          const frame = sshFrameSchema.parse(JSON.parse(line));
          if (frame.type === 'record') {
            data.set(frame.record.operationId, frame.record);
            if (data.size > 16) {
              const oldest = Array.from(data.values()).find((r) => !sshActive(r.state));
              if (oldest) data.delete(oldest.operationId);
            }
          } else {
            const prev = data.get(frame.operationId);
            if (!prev) continue;
            const output = prev.output + frame.text;
            data.set(frame.operationId, {
              ...prev,
              output: output.slice(-SSH_RECENT_CHARS),
              truncated: prev.truncated || output.length > SSH_RECENT_CHARS,
            });
          }
        }
        if (!render)
          render = requestAnimationFrame(() => {
            render = 0;
            set(Array.from(data.values()));
          });
      }
    };
    if (retry) report(false);
    const ended = () => {
      if (!signal.aborted) report(true);
    };
    void read().then(ended, ended);
    return () => {
      controller.abort();
      cancelAnimationFrame(render);
    };
  }, [conversationId, serverId, retry]);
  return { records, lost, reconnect: () => refresh((n) => n + 1) };
}

type Change = (panel: ServerPanel, operationId?: string) => void;
const tabIcons = {
  terminal: 'terminal',
  shared: 'users',
  files: 'folder',
  editor: 'edit',
  transfers: 'download',
} as const;
type Panel = { panel: ServerPanel; operationId?: string | undefined };
function ServerTools({
  server,
  servers = [],
  shared,
  conversationId,
  panel,
  operationId,
  close,
  change,
}: {
  server: SshServerDTO;
  servers?: readonly SshServerDTO[] | undefined;
  shared?: SshShared | undefined;
  conversationId?: string;
  change: Change;
  close?: (() => void) | undefined;
} & Panel) {
  const files = useRemoteFiles(server, conversationId);
  const { records, lost, reconnect } = useOutput(server.id, conversationId);
  const transfers = records.filter((r) => sshTransfer(r.kind)).reverse();
  const count = transfers.filter((r) => sshActive(r.state)).length;
  const picked = records.find((r) => r.operationId === operationId);
  const ordered =
    panel === 'transfers' && picked && sshTransfer(picked.kind)
      ? [picked, ...transfers.filter((r) => r !== picked)]
      : transfers;
  const latest = records.at(-1);
  const manual = useMutation({
    mutationFn: (input: SshPersonalTransfer) => callOperation(transferSshOp, input),
    onMutate: () => change('transfers'),
  });
  const other =
    latest &&
    conversationId &&
    serverPanel(latest.kind) !== panel &&
    panel !== 'terminal' &&
    (panel !== 'editor' || sshActive(latest.state)) &&
    !latest.manual
      ? latest
      : null;
  return (
    <>
      <section className={s.bar} aria-label={C.operations}>
        <div className={s.tabs}>
          {(['terminal', 'shared', 'files', 'editor', 'transfers'] as const).map((key) =>
            (key === 'shared' && !shared && panel !== 'shared') || (key === 'editor' && !files.docs.length) ? null : (
              <button type="button" aria-pressed={panel === key} key={key} onClick={() => change(key)}>
                <Icon name={tabIcons[key]} size="sm" />
                {key === 'transfers' && count ? C.moreTransfers(count) : C.panels[key]}
              </button>
            ),
          )}
        </div>
        {panel === 'terminal' && conversationId && <span className={s.observe}>{C.observing}</span>}
        {close && (
          <div className={s.back}>
            <Button size="sm" onClick={close}>
              {C.back}
            </Button>
          </div>
        )}
      </section>
      {isProductionSshEnvironment(server.environment) && (
        <div className="banner warn" role="note">
          <Icon name="alert" size="sm" />
          <span>{C.prodWarning}</span>
        </div>
      )}
      {lost && <Button onClick={reconnect}>{C.lostStream}</Button>}
      {panel === 'terminal' ? (
        conversationId ? (
          <CommandOutput conversationId={conversationId} records={records} server={server} change={change} />
        ) : (
          <PersonalTerminal id={server.id} />
        )
      ) : panel === 'shared' ? (
        shared && conversationId ? (
          <SharedTerminal key={shared.id} conversationId={conversationId} name={server.name} terminal={shared} />
        ) : (
          <p className="hint">
            {latest?.kind === Kind.Open && sshActive(latest.state) ? T.loading : C.terminalMissing}
          </p>
        )
      ) : panel === 'editor' && files.docs.length ? (
        <RemoteEditor
          files={files}
          server={server}
          servers={servers}
          conversationId={conversationId}
          back={() => change('files')}
        />
      ) : panel === 'files' || panel === 'editor' ? (
        <FilePanel
          key={(server.connectionId ?? '') + (operationId ?? '')}
          server={server}
          conversationId={conversationId}
          active={operationId}
          record={picked}
          edit={(page) => {
            files.open(page);
            change('editor');
          }}
          transfer={manual.mutate}
        />
      ) : (
        <section className={s.log} aria-label={C.transferList}>
          {manual.error && <ErrorState error={manual.error} />}
          {!transfers.length && <p className="hint">{C.emptyTransfers}</p>}
          {ordered.map((r) => (
            <Transfer key={r.operationId} record={r} />
          ))}
        </section>
      )}
      {other && (
        <div className={s.live}>
          <Button variant="ghost" size="sm" onClick={() => change(serverPanel(other.kind), other.operationId)}>
            {C.live} · {C.action[other.kind]} · {C.view}
          </Button>
          {other.kind === Kind.Exec ? (
            <>
              <pre className={s.input}>{other.command}</pre>
              <pre className={s.output}>{other.output.slice(-500)}</pre>
            </>
          ) : sshTransfer(other.kind) ? (
            <Transfer record={other} compact />
          ) : (
            <small>{other.file?.path}</small>
          )}
        </div>
      )}
    </>
  );
}
export function PersonalTools({ server }: { server: SshServerDTO }) {
  const [panel, change] = useState<ServerPanel>('terminal');
  return <ServerTools server={server} panel={panel} change={change} />;
}
export function CommandPanel({
  conversationId,
  serverId,
  close,
  panel,
  operationId,
}: SshRef & Panel & { close: () => void }) {
  const selected = useQuery(selectionQuery(conversationId));
  const server = selected.data?.items.find((i) => i.id === serverId);
  if (selected.error) return <ErrorState error={selected.error} />;
  if (!server) return selected.isPending ? null : <p className="hint">{C.removed}</p>;
  return (
    <div className={s.panel} data-testid="ssh-panel">
      {(!server.connectionId || panel !== 'terminal') && (
        <div className={s.head}>
          <span className="mono">{C.account(server)}</span>
          {!server.connectionId && <ConnectServer server={server} done={() => void selected.refetch()} />}
        </div>
      )}
      <ServerTools
        close={close}
        key={server.id}
        servers={selected.data?.items}
        shared={selected.data?.terminals.find((t) => t.serverId === serverId)}
        server={server}
        panel={panel}
        operationId={operationId}
        conversationId={conversationId}
        change={(key, operation) => showServer(conversationId, server.id, server.name, key, operation)}
      />
    </div>
  );
}
