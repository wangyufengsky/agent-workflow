import {
  API_PREFIX,
  SSH_RECENT_CHARS,
  type SshActivity,
  type SshRecord,
  type SshRef,
  SshState,
  sshActive,
  sshFrameSchema,
  stopSshActivityOp,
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
import s from './command.module.css';
import { ConnectServer } from './connection-dialog.tsx';
import { ServerIdentity } from './identity.tsx';
import { selectionQuery } from './servers.queries.ts';

/** 短命令也可从首帧恢复，切页只释放订阅。输出不进入全局状态。 */
function useOutput({ conversationId, serverId }: SshRef) {
  const [records, set] = useState<SshRecord[]>([]);
  const [lost, report] = useState(false);
  const [retry, refresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const data = new Map<string, SshRecord>();
    let render = 0;
    const read = async () => {
      const res = await fetch(`${API_PREFIX}/ssh/conversations/${conversationId}/servers/${serverId}/output`, {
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

export function StopSsh({ activity }: { activity: SshActivity }) {
  const stop = useMutation({
    mutationFn: () =>
      callOperation(stopSshActivityOp, {
        conversationId: activity.conversationId,
        serverId: activity.serverId,
        operationId: activity.operationId,
      }),
  });
  return (
    <>
      <Button
        size="sm"
        disabled={activity.state === SshState.Stopping}
        pending={stop.isPending}
        onClick={() => stop.mutate()}
      >
        {C.stop}
      </Button>
      {stop.error && <ErrorState error={stop.error} />}
    </>
  );
}

function Output({ conversationId, serverId, name }: { name: string } & SshRef) {
  const { records, lost, reconnect } = useOutput({ conversationId, serverId });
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
        {records.map((record) => (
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
        ))}
      </div>
      {lost && <Button onClick={reconnect}>{C.lostStream}</Button>}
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
export function CommandPanel({ conversationId, serverId, close }: SshRef & { close: () => void }) {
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
      <div className={s.bar}>
        <strong>{C.terminal}</strong>
        <span>{C.observing}</span>
      </div>
      <Output serverId={server.id} conversationId={conversationId} name={server.name} />
    </div>
  );
}
