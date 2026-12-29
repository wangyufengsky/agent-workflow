import {
  closeSshTerminalOp,
  listSshTerminalsOp,
  openSshTerminalOp,
  updateSshTerminalOp,
  writeSshTerminalOp,
} from '@aw/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { queryKeys } from '../../api/query-keys.ts';
import { ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { COMMON_COPY } from '../../copy/common.ts';
import { SSH_COPY as C } from '../../copy/ssh.ts';
import { TERMINAL_COPY as T } from '../../copy/terminal.ts';
import { conversationsQuery } from '../assistant/assistant.queries.ts';
import { titleOf } from '../assistant/conversation-menu.tsx';
import { useComposerFiles } from '../assistant/conversation-references.tsx';
import t from '../terminal/terminal.module.css';
import { TerminalSurface } from '../terminal/terminal-surface.tsx';
import s from './servers.module.css';

function AttachSnippet({ file, close }: { file: File; close: () => void }) {
  const navigate = useNavigate();
  const chats = useQuery(conversationsQuery);
  const [selected, choose] = useState('');
  const candidates = chats.data?.filter((c) => !c.archived);
  const id = candidates?.find((c) => c.id === selected)?.id ?? candidates?.[0]?.id;
  const draft = useComposerFiles(id);
  return (
    <Dialog
      open
      title={C.destination}
      onOpenChange={(v) => !v && close()}
      footer={
        <>
          <Button onClick={close}>{COMMON_COPY.cancel}</Button>
          <Button
            variant="primary"
            disabled={!id || draft.full}
            onClick={() => {
              if (!id) return;
              draft.addFiles([file]);
              close();
              void navigate({ to: ROUTES.home, search: { conversation: id } });
            }}
          >
            {C.attach}
          </Button>
        </>
      }
    >
      {chats.error ? (
        <ErrorState error={chats.error} />
      ) : id ? (
        <select className="select" aria-label={C.destination} value={id} onChange={(e) => choose(e.target.value)}>
          {candidates?.map((c) => (
            <option key={c.id} value={c.id}>
              {titleOf(c)}
            </option>
          ))}
        </select>
      ) : (
        <p>{chats.isPending ? COMMON_COPY.loading : C.noChat}</p>
      )}
      {draft.full && <p>{C.full}</p>}
    </Dialog>
  );
}
export function PersonalTerminal({ id }: { id: string }) {
  const list = useQuery({
    queryKey: queryKeys.sshTerminals(id),
    queryFn: async () => (await callOperation(listSshTerminalsOp, { id })).items,
  });
  const [chosen, select] = useState<string>();
  const [version, retry] = useState(0);
  const [font, setFont] = useState(13);
  const [file, attach] = useState<File>();
  const active = list.data?.find((item) => item.id === chosen) ?? list.data?.[0];
  const start = useMutation({
    mutationFn: () => callOperation(openSshTerminalOp, { id }),
    onSuccess: async (item) => {
      await list.refetch();
      select(item.id);
    },
  });
  const ref = { id, terminalId: active?.id ?? '' };
  const add = (
    <Button
      size="sm"
      variant={active ? 'secondary' : 'primary'}
      icon={active ? 'plus' : 'terminal'}
      pending={start.isPending}
      onClick={() => start.mutate()}
    >
      {active ? T.new : C.open}
    </Button>
  );
  return (
    <section className={t.panel} aria-label={C.personal}>
      {(list.error || start.error) && (
        <ErrorState error={list.error ?? start.error} onRetry={() => void list.refetch()} />
      )}
      {active ? (
        <>
          <div className={t.row}>
            <strong>{C.personal}</strong>
            {list.data?.map((item) => (
              <button
                type="button"
                key={item.id}
                className={s.tab}
                aria-pressed={active.id === item.id}
                onClick={() => select(item.id)}
              >
                {item.title}
              </button>
            ))}
            <span className="grow" />
            {add}
          </div>
          <TerminalSurface
            key={active.id + version}
            terminal={active}
            retry={() => retry(version + 1)}
            font={font}
            onFont={setFont}
            onAttach={attach}
            path={`/ssh/servers/${encodeURIComponent(id)}/terminals/${encodeURIComponent(active.id)}/output`}
            actions={{
              refresh: () => list.refetch(),
              write: (data) => callOperation(writeSshTerminalOp, { ...ref, data }),
              update: (fields) => callOperation(updateSshTerminalOp, { ...ref, ...fields }),
              close: () => callOperation(closeSshTerminalOp, ref),
            }}
          />
        </>
      ) : list.data ? (
        <div className={t.empty}>
          <strong>{C.personal}</strong>
          <small>{C.noTerm}</small>
          {add}
        </div>
      ) : list.isPending ? (
        <span role="status">{T.loading}</span>
      ) : null}
      {file && <AttachSnippet file={file} close={() => attach(undefined)} />}
    </section>
  );
}
