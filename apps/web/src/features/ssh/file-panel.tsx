import {
  browseSshOp,
  DIFF_FILE_MAX_BYTES,
  SshActivityKind as Kind,
  type SshPersonalTransfer,
  type SshRecord,
  type SshServerDTO,
  SshState,
  sshActive,
} from '@aw/shared';
import { useMutation } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { formatBytes } from '../../copy/common.ts';
import { SSH_COPY as C } from '../../copy/ssh.ts';
import { TERMINAL_COPY as T } from '../../copy/terminal.ts';
import { useComposerFiles } from '../assistant/conversation-references.tsx';
import s from './command.module.css';
import { AttachSnippet } from './personal-terminal.tsx';

import { RemoteDiff } from './remote-diff.tsx';
import {
  fileScope,
  fullPage,
  type Location,
  remoteCitation,
  remoteFile,
  type TextPage,
  useLocations,
} from './remote-files.ts';

type Props = {
  server: SshServerDTO;
  conversationId: string | undefined;
  active: string | undefined;
  record: SshRecord | undefined;
  edit: (page: TextPage) => void;
  transfer: (input: SshPersonalTransfer) => void;
};
const child = (dir: string, name: string) => dir.replace(/\/$/, '') + '/' + name;
const parent = (path: string) => path.slice(0, path.lastIndexOf('/')) || '/';

/** 自动跟随只用正在执行的读取结果。用户点击后才发独立的浏览请求。 */
export function FilePanel({ server, conversationId, active, record, transfer, edit }: Props) {
  const { id, connectionId } = server;
  const draft = useComposerFiles(conversationId);
  const [citation, attach] = useState<File>();
  const [locations, remember] = useLocations(fileScope(server, conversationId));
  const [startAt] = useState(() => locations.find((l) => l.operation === active));
  const [previous, pages] = useState<number[]>(startAt?.previous ?? []);
  const preview = useRef<HTMLPreElement>(null);
  const upload = useRef<HTMLInputElement>(null);
  const pathInput = useRef<HTMLInputElement>(null);
  const copy = useMutation({ mutationFn: (path: string) => navigator.clipboard.writeText(path) });
  const {
    mutate: read,
    data,
    variables,
    error,
    isPending,
  } = useMutation({
    mutationFn: (location: Location) =>
      callOperation(browseSshOp, {
        id,
        connectionId: connectionId ?? '',
        conversationId,
        path: location.path,
        directory: location.directory,
        cursor: location.cursor,
      }),
    onSuccess: (_, location) => remember([{ ...location, operation: active }]),
  });
  const enabled = !!connectionId && !!server.sftp;
  useEffect(() => {
    if (enabled && (startAt || !active)) read(startAt ?? { path: '.', directory: true });
  }, [active, enabled, read, startAt]);
  const page = variables ? data : record?.page;
  const path = page?.path ?? variables?.path ?? record?.file?.path ?? '.';
  const dir = page?.kind === 'directory';
  const editor = useMutation({
    mutationFn: async () => (fullPage(page) ? page : remoteFile(server, conversationId, path)),
    onSuccess: (actual) => {
      if (fullPage(actual)) {
        remember([{ path: actual.path, directory: false }]);
        edit(actual);
      }
    },
  });
  function open(path: string, directory: boolean) {
    pages([]);
    copy.reset();
    editor.reset();
    read({ path, directory });
  }
  function turn(cursor: number, stack: number[]) {
    pages(stack);
    read({ path, directory: dir, cursor, previous: stack });
  }
  function start(localPath: string, kind: SshPersonalTransfer['kind']) {
    if (!connectionId || !localPath) return;
    const name = localPath.split(/[\\/]/).at(-1);
    if (kind === Kind.Upload && !name) return;
    transfer({
      id,
      connectionId,
      conversationId,
      localPath,
      kind,
      path: kind === Kind.Upload ? child(path, name ?? '') : path,
    });
  }
  async function folder(kind: SshPersonalTransfer['kind']) {
    const chosen = await window.aw?.selectDirectory();
    if (chosen) start(chosen, kind);
  }
  if (!connectionId) return <p className="hint">{C.noAccess}</p>;
  if (!server.sftp) return <p className="hint">{C.sftpMissing}</p>;
  return (
    <div className={s.log} data-testid="ssh-files">
      <form
        className={s.controls}
        onSubmit={(e) => {
          e.preventDefault();
          open(pathInput.current?.value || '.', true);
        }}
      >
        <Button size="sm" disabled={path === '/' || isPending} onClick={() => open(parent(path), true)}>
          {C.parent}
        </Button>
        <input className="input mono" aria-label={C.selectRemote} key={path} ref={pathInput} defaultValue={path} />
        <Button size="sm" type="submit" disabled={isPending}>
          {C.browse}
        </Button>
        <Button size="sm" disabled={isPending} onClick={() => open(pathInput.current?.value || '.', false)}>
          {C.inputFile}
        </Button>
      </form>
      {error && <ErrorState error={error} />}
      {!variables && record?.file?.conflict ? (
        <div role="status" className={s.warning}>
          {record.file.completed ? C.changedAfter : C.conflict}
        </div>
      ) : (
        !variables && record?.error && <pre className={s.output}>{record.error}</pre>
      )}
      {!variables && record?.edit && (
        <>
          <strong>{record.state === SshState.Completed ? C.editedRemote : C.diffChange}</strong>
          <RemoteDiff
            path={path}
            before={record.edit.oldText}
            after={record.edit.newText}
            from={record.edit.latest ? C.current : C.original}
            to={record.state === SshState.Completed ? C.diffChange : C.proposal}
          />
        </>
      )}
      {editor.error && <ErrorState error={editor.error} />}
      {editor.data && !fullPage(editor.data) && <p className="hint">{C.badPage}</p>}
      {isPending || (!variables && record && sshActive(record.state)) ? (
        <span role="status">{C.loading}</span>
      ) : !page ? (
        <Button size="sm" onClick={() => open('.', true)}>
          {C.retryPreview}
        </Button>
      ) : (
        <>
          <div className={s.row}>
            <span>
              {dir ? C.fileCount(page.items.length) : C.bytes(page.size)} · {new Date(page.modifiedAt).toLocaleString()}
            </span>
            <div className={s.controls}>
              {page.kind === 'text' &&
                (page.size > DIFF_FILE_MAX_BYTES ? (
                  <small>{C.editLimit}</small>
                ) : (
                  <Button size="sm" pending={editor.isPending} onClick={() => editor.mutate()}>
                    {C.editRemote}
                  </Button>
                ))}
              <Button size="sm" variant="ghost" onClick={() => open(path, dir)}>
                {C.reload}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => copy.mutate(path)}>
                {copy.isSuccess ? T.copied : C.copyPath}
              </Button>
            </div>
          </div>
          {copy.error && <ErrorState error={copy.error} />}
          {window.aw ? (
            <div className={s.controls}>
              {dir && (
                <>
                  <input
                    hidden
                    ref={upload}
                    type="file"
                    aria-label={C.upload}
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      if (file) start(window.aw?.getPathForFile(file) ?? '', Kind.Upload);
                      e.target.value = '';
                    }}
                  />
                  <Button size="sm" onClick={() => upload.current?.click()}>
                    {C.upload}
                  </Button>
                  <Button size="sm" onClick={() => void folder(Kind.Upload)}>
                    {C.uploadFolder}
                  </Button>
                </>
              )}
              <Button size="sm" icon="download" disabled={path === '/'} onClick={() => void folder(Kind.Download)}>
                {C.download}
              </Button>
              {dir && <span className="hint">{server.safeReplace === false ? C.direct : C.replace}</span>}
            </div>
          ) : (
            <span className="hint">{C.desktopTransfer}</span>
          )}
          {page.kind === 'directory' ? (
            <div className={s.tree}>
              {!page.items.length && <p className="hint">{C.emptyFolder}</p>}
              {page.items.map((item) => (
                <button type="button" key={item.name} onClick={() => open(child(path, item.name), item.directory)}>
                  <Icon name={item.directory ? 'folder' : 'file'} size="sm" />
                  <span>{item.name}</span>
                  <small>
                    {[item.link && C.link, !item.directory && formatBytes(item.size)].filter(Boolean).join(' · ')}
                  </small>
                </button>
              ))}
            </div>
          ) : page.kind === 'text' ? (
            <>
              <pre ref={preview} className={s.output} data-testid="ssh-preview">
                {page.text}
              </pre>
              <Button
                size="sm"
                disabled={!!conversationId && draft.full}
                onClick={() => {
                  const selected = window.getSelection();
                  const text =
                    selected &&
                    preview.current?.contains(selected.anchorNode) &&
                    preview.current.contains(selected.focusNode)
                      ? selected.toString()
                      : '';
                  const file = remoteCitation(server, path, text || page.text);
                  if (conversationId) draft.addFiles([file]);
                  else attach(file);
                }}
              >
                {C.cite}
              </Button>
            </>
          ) : (
            <p className="hint">{C.binary}</p>
          )}
          <div className={s.controls}>
            {previous.length > 0 && (
              <Button size="sm" onClick={() => turn(previous.at(-1) ?? 0, previous.slice(0, -1))}>
                {C.previousPage}
              </Button>
            )}
            {page.next !== null && (
              <Button
                size="sm"
                onClick={() => {
                  if (page.next !== null) turn(page.next, [...previous, variables?.cursor ?? 0]);
                }}
              >
                {C.moreFiles}
              </Button>
            )}
          </div>
        </>
      )}
      {citation && <AttachSnippet file={citation} close={() => attach(undefined)} />}
    </div>
  );
}
