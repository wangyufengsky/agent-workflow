import {
  API_PREFIX,
  SshActivityKind as Kind,
  SSH_RECENT_CHARS,
  type SshPersonalTransfer,
  type SshRecord,
  type SshRef,
  type SshServerDTO,
  type SshShared,
  SshState,
  sshActive,
  sshFrameSchema,
  sshInteractive,
  sshTransfer,
  transferSshOp,
} from '@aw/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { apiToken, callOperation } from '../../api/client.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { SSH_COPY as C } from '../../copy/ssh.ts';
import { TERMINAL_COPY as T } from '../../copy/terminal.ts';
import { useUiStore } from '../../state/ui.store.ts';
import { prefillTextDraft } from '../../state/use-text-draft.ts';
import { useComposerFiles } from '../assistant/conversation-references.tsx';
import { type ServerPanel, serverPanel, showServer } from '../assistant/workspace-state.ts';
import s from './command.module.css';
import { ConnectServer } from './connection-dialog.tsx';
import { FilePanel } from './file-panel.tsx';
import { ServerIdentity } from './identity.tsx';
import { PersonalTerminal } from './personal-terminal.tsx';
import { RemoteEditor } from './remote-editor.tsx';
import { useRemoteFiles } from './remote-files.ts';
import { selectionQuery } from './servers.queries.ts';
import { SharedTerminal } from './shared-terminal.tsx';
import { StopSsh, Transfer } from './transfer.tsx';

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
function Output({
  conversationId,
  records,
  name,
  change,
}: {
  name: string;
  conversationId: string;
  records: SshRecord[];
  change: Change;
}) {
  const bottom = useRef(true);
  const [paused, pause] = useState(false);
  const [selection, choose] = useState<{ text: string; directory: string }>();
  const scroll = useRef<HTMLDivElement>(null);
  const draft = useComposerFiles(conversationId);
  const copy = useMutation({ mutationFn: (text: string) => navigator.clipboard.writeText(text) });
  function latest() {
    if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
    bottom.current = true;
    pause(false);
  }
  useLayoutEffect(() => {
    if (bottom.current && records.length && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [records]);
  return (
    <>
      <div
        className={s.log}
        ref={scroll}
        onScroll={(event) => {
          const el = event.currentTarget;
          bottom.current = el.scrollHeight - el.clientHeight - el.scrollTop < 12;
          pause(!bottom.current);
        }}
      >
        {records.length === 0 && <p className="hint">{C.ready}</p>}
        {records.map((record) =>
          sshInteractive(record.kind) ? (
            <div className={s.entry} key={record.operationId}>
              <Button size="sm" variant="ghost" onClick={() => change('shared')}>
                {C.action[record.kind]} · {C.receipt(record)} · {C.view}
              </Button>
            </div>
          ) : record.file ? (
            <div className={s.entry} key={record.operationId}>
              {sshTransfer(record.kind) && <Transfer record={record} compact />}
              <Button size="sm" variant="ghost" onClick={() => change(serverPanel(record.kind), record.operationId)}>
                {C.action[record.kind]} · {record.file.path} · {C.view}
              </Button>
            </div>
          ) : (
            <section key={record.operationId} className={s.entry} data-state={record.state}>
              <div className={s.row}>
                <time>{new Date(record.startedAt).toLocaleTimeString()}</time>
                <span className="mono">{record.directory || C.initial}</span>
              </div>
              <pre className={s.input}>{record.command}</pre>
              {record.truncated && <small>{C.recent}</small>}
              <pre
                className={s.output}
                onPointerUp={(event) => {
                  const sel = window.getSelection();
                  if (
                    sel &&
                    event.currentTarget.contains(sel.anchorNode) &&
                    event.currentTarget.contains(sel.focusNode) &&
                    sel.toString()
                  )
                    choose({ text: sel.toString(), directory: record.directory });
                  else choose(undefined);
                }}
              >
                {record.output}
              </pre>
              <div className={s.row}>
                <strong className={s.result}>{C.receipt(record)}</strong>
                {sshActive(record.state) && <StopSsh activity={record} />}
              </div>
              {record.state === SshState.Unknown && (
                <div className={s.row}>
                  <span>{C.noResult}</span>
                  <Button
                    size="sm"
                    onClick={() => {
                      prefillTextDraft(`assistant:${conversationId}`, C.checkPrompt(name), true);
                      useUiStore.getState().focusHomeInput();
                    }}
                  >
                    {C.check}
                  </Button>
                </div>
              )}
            </section>
          ),
        )}
      </div>

      {paused && (
        <Button size="sm" onClick={latest}>
          {C.latest}
        </Button>
      )}
      {selection && (
        <div className={s.row}>
          <Button size="sm" onClick={() => copy.mutate(selection.text)}>
            {copy.isSuccess ? T.copied : T.copy}
          </Button>
          <Button
            size="sm"
            disabled={draft.full}
            onClick={() => {
              draft.addFiles([
                new File([name, ' · ', selection.directory || C.initial, '\n', selection.text], C.outputFile(name), {
                  type: 'text/plain',
                }),
              ]);
              choose(undefined);
              useUiStore.getState().focusHomeInput();
            }}
          >
            {C.excerpt}
          </Button>
          {copy.error && <ErrorState error={copy.error} />}
        </div>
      )}
    </>
  );
}
type Panel = { panel: ServerPanel; operationId?: string | undefined };
function ServerTools({
  server,
  servers = [],
  shared,
  conversationId,
  panel,
  operationId,
  change,
}: {
  server: SshServerDTO;
  servers?: readonly SshServerDTO[] | undefined;
  shared?: SshShared | undefined;
  conversationId?: string;
  change: Change;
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
        <div className={s.controls}>
          {(['terminal', 'shared', 'files', 'editor', 'transfers'] as const).map((key) =>
            (key === 'shared' && !shared && panel !== 'shared') || (key === 'editor' && !files.docs.length) ? null : (
              <Button
                size="sm"
                variant={panel === key ? 'secondary' : 'ghost'}
                aria-pressed={panel === key}
                key={key}
                onClick={() => change(key)}
              >
                {key === 'transfers' && count ? C.moreTransfers(count) : C.panels[key]}
              </Button>
            ),
          )}
        </div>
        {panel === 'terminal' && conversationId && <span>{C.observing}</span>}
      </section>
      {lost && <Button onClick={reconnect}>{C.lostStream}</Button>}
      {panel === 'terminal' ? (
        conversationId ? (
          <Output conversationId={conversationId} records={records} name={server.name} change={change} />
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
      <div className={s.head}>
        <ServerIdentity server={server} />
        <div className={s.back}>
          <Button size="sm" onClick={close}>
            {C.back}
          </Button>
        </div>
        {!server.connectionId && <ConnectServer server={server} done={() => void selected.refetch()} />}
      </div>
      <ServerTools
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
