import { type SshServerDTO, SshState, saveSshTextOp } from '@aw/shared';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { SSH_COPY as C } from '../../copy/ssh.ts';
import { useUiStore } from '../../state/ui.store.ts';
import { useComposerFiles } from '../assistant/conversation-references.tsx';
import { SourceText } from '../assistant/source-text.tsx';
import { revealConversation } from '../assistant/workspace-state.ts';
import s from './command.module.css';
import { AttachSnippet } from './personal-terminal.tsx';
import { RemoteDiff } from './remote-diff.tsx';
import { type Document, fullPage, type RemoteFiles, remoteCitation, remoteFile } from './remote-files.ts';

type Props = {
  server: SshServerDTO;
  servers: readonly SshServerDTO[];
  conversationId: string | undefined;
  files: RemoteFiles;
  back: () => void;
};
export function RemoteEditor(props: Props) {
  const { docs, open } = props.files;
  const doc = docs[0];
  if (!doc)
    return (
      <Button size="sm" onClick={props.back}>
        {C.returnToFiles}
      </Button>
    );
  return (
    <section className={s.editor} data-testid="ssh-editor">
      <div className={s.docTabs}>
        {docs.map((d) => (
          <Button
            key={d.base.path}
            size="sm"
            variant={d === doc ? 'secondary' : 'ghost'}
            title={d.base.path}
            aria-pressed={d === doc}
            onClick={() => open(d.base)}
          >
            {d.value !== d.base.text ? '● ' : ''}
            {d.base.path.split('/').at(-1)}
          </Button>
        ))}
      </div>
      <Edit key={doc.base.path} {...props} doc={doc} />
    </section>
  );
}
function Edit({ server, servers, conversationId, files, back, doc }: Props & { doc: Document }) {
  const { base, value, view } = doc;
  const { path } = base;
  const changed = value !== base.text;
  const draft = useComposerFiles(conversationId);
  const [citation, attach] = useState<File>();
  const [ask, confirm] = useState(false);
  const [target, pick] = useState('');
  const peers = servers.filter((s) => s.id !== server.id && s.sftp && !!s.connectionId);
  const other = peers.find((s) => s.id === target) ?? peers[0];
  const online = !!server.connectionId && !!server.sftp;
  const update = (patch: Partial<Document>) => files.update(doc, patch);
  const compare = useMutation({
    mutationFn: async (peer: SshServerDTO) => {
      const [left, right] = await Promise.all([server, peer].map((s) => remoteFile(s, conversationId, path)));
      return { left, right, id: peer.id };
    },
  });
  const pair = compare.data?.id === other?.id ? compare.data : undefined;
  const save = useMutation({
    mutationFn: async () => {
      const result = await callOperation(saveSshTextOp, {
        id: server.id,
        connectionId: server.connectionId ?? '',
        conversationId,
        path,
        version: base.version,
        text: value,
      });
      const { page, file } = result;
      if (fullPage(page)) {
        if (file.conflict)
          update({ base: page, view: 'diff', conflict: file.completed ? C.changedAfter : C.conflict, saved: false });
        else if (result.state === SshState.Completed)
          update({ base: page, value: page.text, view: 'text', saved: true, conflict: undefined });
      }
      return result;
    },
  });
  const reload = useMutation({
    mutationFn: async () => {
      const fresh = await remoteFile(server, conversationId, path);
      if (fullPage(fresh)) {
        if (changed && fresh.version !== base.version)
          update({ base: fresh, view: 'diff', conflict: C.conflict, saved: false });
        else if (!changed) update({ base: fresh, value: fresh.text, conflict: undefined, saved: false, view: 'text' });
      }
      return fresh;
    },
  });
  const pending = save.isPending || reload.isPending;
  function close() {
    files.close(path);
    if (files.docs.length === 1) back();
  }
  function switchView(next: Document['view']) {
    compare.reset();
    update({ view: next });
  }
  function change(text: string) {
    const next = base.text.includes('\r\n') && !/(^|[^\r])\n/u.test(base.text) ? text.replaceAll('\n', '\r\n') : text;
    update({ value: next, saved: false });
  }
  const issue = save.error ?? reload.error ?? compare.error;
  const receipt = save.data;
  return (
    <>
      <div className={s.editorHead}>
        <strong className="mono">{path}</strong>
        <small>{changed ? C.draft : new Date(base.modifiedAt).toLocaleString()}</small>
      </div>
      <section className={s.controls} aria-label={C.controls}>
        <Button size="sm" aria-pressed={!pair && view === 'text'} onClick={() => switchView('text')}>
          {C.edit}
        </Button>
        <Button size="sm" aria-pressed={!pair && view === 'diff'} onClick={() => switchView('diff')}>
          {C.diffTitle}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={!online || pending}
          pending={reload.isPending}
          onClick={() => {
            compare.reset();
            save.reset();
            reload.mutate();
          }}
        >
          {C.reread}
        </Button>
        <Button size="sm" variant="ghost" disabled={pending} onClick={() => (changed ? confirm(true) : close())}>
          {C.closeFile}
        </Button>
        <span className="grow" />
        <Button
          size="sm"
          variant="primary"
          disabled={!changed || !online || pending || !!pair}
          pending={save.isPending}
          onClick={() => {
            reload.reset();
            save.mutate();
          }}
        >
          {C.saveRemote}
        </Button>
      </section>
      {other && (
        <div className={s.controls}>
          <select
            className="select grow"
            aria-label={C.compareWith}
            value={other.id}
            onChange={(e) => {
              pick(e.target.value);
              compare.reset();
            }}
          >
            {peers.map((peer) => (
              <option key={peer.id} value={peer.id}>
                {C.location(peer)}
              </option>
            ))}
          </select>
          <Button
            size="sm"
            disabled={!online || pending}
            pending={compare.isPending}
            onClick={() => compare.mutate(other)}
          >
            {C.compare}
          </Button>
        </div>
      )}
      {!online ? <small role="status">{C.noAccess}</small> : server.safeReplace === false && <small>{C.direct}</small>}
      {issue && <ErrorState error={issue} />}
      {doc.saved && (
        <span role="status" className="hint">
          {C.savedRemote}
        </span>
      )}
      {doc.conflict && (
        <div className={s.warning} role="status">
          {doc.conflict}
        </div>
      )}
      {receipt && receipt.state !== SshState.Completed && !receipt.file.conflict && (
        <div className={s.warning} role="status">
          {receipt.file.incomplete ? C.incomplete : C.writeFailed} {receipt.error}
        </div>
      )}
      {((reload.data && !fullPage(reload.data)) || (receipt?.file.conflict && !fullPage(receipt.page))) && (
        <p className="hint" role="status">
          {C.badPage}
        </p>
      )}
      {pair && other ? (
        <>
          <small>{C.compareActual}</small>
          {fullPage(pair.left) && fullPage(pair.right) ? (
            <RemoteDiff
              path={path}
              before={pair.left.text}
              after={pair.right.text}
              from={C.location(server)}
              to={C.location(other)}
              split
            />
          ) : (
            <p role="status">{C.badPage}</p>
          )}
        </>
      ) : view === 'diff' ? (
        <RemoteDiff path={path} before={base.text} after={value} />
      ) : (
        <SourceText
          id={conversationId ?? files.scope}
          path={path}
          label={C.editRemote}
          content={value}
          onChange={change}
          readOnly={pending}
          full={!!conversationId && draft.full}
          cite={(lines, element) => {
            const file = remoteCitation(server, path, value, lines, changed);
            if (conversationId) {
              draft.addFiles([file]);
              revealConversation(conversationId, element);
              useUiStore.getState().focusHomeInput();
            } else attach(file);
          }}
        />
      )}
      {citation && <AttachSnippet file={citation} close={() => attach(undefined)} />}
      {ask && (
        <Dialog
          open
          title={C.closeDirty}
          onOpenChange={confirm}
          footer={
            <>
              <Button onClick={() => confirm(false)}>{C.keepEditing}</Button>
              <Button variant="danger" onClick={close}>
                {C.discard}
              </Button>
            </>
          }
        >
          <p>{C.location(server)}</p>
          <p className="mono">{path}</p>
        </Dialog>
      )}
    </>
  );
}
