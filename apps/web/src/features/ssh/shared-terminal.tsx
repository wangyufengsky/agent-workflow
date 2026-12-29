import { controlSharedSshOp, inputSharedSshOp, type SshShared, SshWriter, updateSharedSshOp } from '@aw/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { SSH_COPY as C } from '../../copy/ssh.ts';
import { useComposerFiles } from '../assistant/conversation-references.tsx';
import t from '../terminal/terminal.module.css';
import { TerminalSurface } from '../terminal/terminal-surface.tsx';
import s from './command.module.css';
import { selectionQuery } from './servers.queries.ts';

export function SharedTerminal({
  terminal,
  conversationId,
  name,
}: {
  terminal: SshShared;
  conversationId: string;
  name: string;
}) {
  const query = useQueryClient();
  const draft = useComposerFiles(conversationId);
  const [version, retry] = useState(0);
  const [font, setFont] = useState(13);
  const { serverId, id: terminalId, revision } = terminal;
  const ref = { conversationId, serverId, terminalId };
  const readOnly = terminal.writer !== SshWriter.User || !terminal.running;
  const refresh = () => query.invalidateQueries({ queryKey: selectionQuery(conversationId).queryKey });
  const switchWriter = useMutation({
    mutationFn: () => callOperation(controlSharedSshOp, { ...ref, revision, action: readOnly ? 'take' : 'return' }),
    onSettled: refresh,
  });
  return (
    <section className={`${t.panel} ${s.shared}`} aria-label={C.panels.shared}>
      <div className={t.row}>
        <strong>{terminal.title}</strong>
        {terminal.running && (
          <>
            <small role="status">{readOnly ? C.observing : C.controlling}</small>
            <span className="grow" />
            <Button variant="primary" size="sm" pending={switchWriter.isPending} onClick={() => switchWriter.mutate()}>
              {readOnly ? C.take : C.handBack}
            </Button>
          </>
        )}
      </div>
      {terminal.truncated && <small>{C.recent}</small>}
      {switchWriter.error && <ErrorState error={switchWriter.error} />}
      <TerminalSurface
        key={version}
        terminal={terminal}
        shared={{ readOnly, notice: C.controlling }}
        retry={() => retry(version + 1)}
        font={font}
        onFont={setFont}
        onAttach={(file) =>
          draft.addFiles([
            new File([name, ' · ', terminal.title, ' · ', terminal.cwd || C.initial, '\n', file], C.outputFile(name), {
              type: 'text/plain',
            }),
          ])
        }
        path={`/ssh/conversations/${conversationId}/servers/${serverId}/terminals/${terminalId}/output`}
        actions={{
          refresh,
          write: (data) => callOperation(inputSharedSshOp, { ...ref, revision, data }),
          update: (fields) => callOperation(updateSharedSshOp, { ...ref, ...fields }),
          close: () => callOperation(controlSharedSshOp, { ...ref, revision, action: 'close' }),
        }}
      />
    </section>
  );
}
