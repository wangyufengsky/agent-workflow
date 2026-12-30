import { type SshRecord, type SshServerDTO, SshState, sshActive, sshInteractive, sshTransfer } from '@aw/shared';
import { useMutation } from '@tanstack/react-query';
import { useLayoutEffect, useRef, useState } from 'react';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { HighlightedCode } from '../../components/highlighted-code.tsx';
import { Icon } from '../../components/icon.tsx';
import { SSH_COPY as C } from '../../copy/ssh.ts';
import { TERMINAL_COPY as T } from '../../copy/terminal.ts';
import { useUiStore } from '../../state/ui.store.ts';
import { prefillTextDraft } from '../../state/use-text-draft.ts';
import { useComposerFiles } from '../assistant/conversation-references.tsx';
import { type ServerPanel, serverPanel } from '../assistant/workspace-state.ts';
import s from './command.module.css';
import t from './command-output.module.css';
import { StopSsh, Transfer } from './transfer.tsx';

type Change = (panel: ServerPanel, operationId?: string) => void;
export function CommandOutput({
  conversationId,
  records,
  server,
  change,
}: {
  server: SshServerDTO;
  conversationId: string;
  records: SshRecord[];
  change: Change;
}) {
  const { name } = server;
  // 只折叠已有记录，之后到达的新命令仍然直接显示。
  const [folded, fold] = useState<string[]>([]);
  const commands = records.filter((r) => !r.file && !sshInteractive(r.kind));
  const latestCommand = commands.at(-1);
  const directory = latestCommand?.directory ?? server.initialDirectory;
  const hidden = commands.length > 0 && commands.every((r) => folded.includes(r.operationId));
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
    <div className={t.terminal} data-testid="ssh-output">
      <div className={t.host}>
        <span className={t.account} title={C.account(server)}>
          {C.account(server)}
        </span>
        <span className={t.dir} title={directory || C.initial}>
          {directory || C.initial}
        </span>
        <span className={t.kind}>{C.aiTerminal}</span>
      </div>
      <div
        className={t.log}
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
            <div className={t.entry} key={record.operationId}>
              <Button size="sm" variant="ghost" onClick={() => change('shared')}>
                {C.action[record.kind]} · {C.receipt(record)} · {C.view}
              </Button>
            </div>
          ) : record.file ? (
            <div className={t.entry} key={record.operationId}>
              {sshTransfer(record.kind) && <Transfer record={record} compact />}
              <Button size="sm" variant="ghost" onClick={() => change(serverPanel(record.kind), record.operationId)}>
                {C.action[record.kind]} · {record.file.path} · {C.view}
              </Button>
            </div>
          ) : (
            <section key={record.operationId} className={t.entry} data-state={record.state}>
              {record.directory !== directory && <div className={t.workingDir}>{record.directory || C.initial}</div>}
              <div className={t.command}>
                <button
                  type="button"
                  className={t.prompt}
                  aria-label={folded.includes(record.operationId) ? C.expandOne : C.collapseOne}
                  aria-expanded={!folded.includes(record.operationId)}
                  onClick={() =>
                    fold(
                      folded.includes(record.operationId)
                        ? folded.filter((id) => id !== record.operationId)
                        : [...folded, record.operationId],
                    )
                  }
                >
                  <Icon name="chevRight" size="sm" />
                </button>
                <pre className={t.input}>
                  <HighlightedCode language="shell" text={record.command} />
                </pre>
                <span
                  className={t.result}
                  title={new Date(record.startedAt).toLocaleTimeString() + ' · ' + C.receipt(record)}
                >
                  {record.state === SshState.Completed ? (
                    <>
                      <span className="sr">{C.receipt(record)}</span>
                      <span aria-hidden="true">{C.executionTime(record)}</span>
                      <Icon name="check" size="sm" />
                    </>
                  ) : (
                    C.receipt(record)
                  )}
                </span>
              </div>
              {record.truncated && <small>{C.recent}</small>}
              <pre
                hidden={folded.includes(record.operationId)}
                className={t.output}
                data-testid="ssh-command-output"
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
              {sshActive(record.state) && <StopSsh activity={record} />}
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

      <div className={t.foot}>
        {latestCommand && (
          <span className={t.state} data-state={latestCommand.state}>
            <Icon
              name={
                latestCommand.state === SshState.Completed
                  ? 'check'
                  : sshActive(latestCommand.state)
                    ? 'terminal'
                    : 'alert'
              }
              size="sm"
            />
            {C.state[latestCommand.state]}
          </span>
        )}
        {paused && (
          <Button size="sm" onClick={latest}>
            {C.latest}
          </Button>
        )}
        {commands.length > 0 && (
          <button
            type="button"
            className={t.fold}
            onClick={() => fold(hidden ? [] : commands.map((r) => r.operationId))}
          >
            <Icon name={hidden ? 'chevDown' : 'chevRight'} size="sm" />
            {hidden ? C.expandOutput : C.collapse}
          </button>
        )}
      </div>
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
    </div>
  );
}
