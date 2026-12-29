import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import {
  AppError,
  ErrorCode,
  SshActivityKind as Kind,
  type SshBrowse,
  type SshDownload,
  type SshFilePage,
  type SshFileProgress,
  type SshFileResult,
  type SshPersonalTransfer,
  type SshSaveText,
  type SshServerDTO,
  SshState,
  type SshTarget,
  type SshUpload,
  sshActive,
  sshTransfer,
} from '@aw/shared';
import { localDestination } from '../../core/output-path.ts';
import { openLocalFile } from '../attachments/index.ts';
import { type ActivityDeps, type Selection, selection } from './ssh.activities.ts';
import type { SshConnection } from './ssh.client.ts';
import { download, type UploadSource, upload } from './ssh.directories.ts';
import { conflictDiff, type Edit, editText, firstPage } from './ssh.edit.ts';
import { browse, fileProblem, remotePath, sftpUnavailable, withSftp } from './ssh.sftp.ts';
import type { Destination } from './ssh.transfer.ts';

/** 权限与原件归属由会话侧在执行时判定，SFTP 不接受模型给出的本机路径。 */
export type SshFileAccess = {
  source(id: string, input: SshUpload): NonNullable<SshTarget['source']>;
  open(id: string, input: SshUpload): Promise<UploadSource>;
  destination(id: string, input: SshDownload, server: string): Destination;
};
type Remote = {
  manual?: boolean;
  selected: Selection;
  connection: SshConnection;
  target: SshFileResult['server'] & { safeReplace?: boolean | undefined };
};
type Work =
  | { kind: typeof Kind.List | typeof Kind.Read; cursor?: number | undefined; forEdit?: boolean | undefined }
  | { kind: typeof Kind.Edit; edit: Edit }
  | { kind: typeof Kind.Upload; source: UploadSource; attachment_id?: string | undefined; local: string }
  | { kind: typeof Kind.Download; folder: Destination; name?: string | undefined; local?: string | undefined };

export function activeTransfers(selected?: Selection) {
  return selected?.list().filter((r) => sshTransfer(r.kind) && sshActive(r.state)).length ?? 0;
}

export async function runFile(
  { selected, connection, target, manual }: Remote,
  path: string,
  work: Work,
  signal?: AbortSignal,
): Promise<SshFileResult> {
  try {
    if (!connection.sftp) throw sftpUnavailable();
    const { name, environment, host, port, username, directory } = target;
    const server = { name, environment, host, port, username, directory };
    const file: SshFileProgress = {
      path: remotePath(directory, path),
      bytes: 0,
      completed: 0,
      ...('local' in work && work.local ? { local: work.local } : {}),
      ...(work.kind === Kind.Upload && work.attachment_id ? { attachment_id: work.attachment_id } : {}),
    };
    const action = selected.start({ kind: work.kind, directory, command: '', file, ...(manual && { manual }) }, signal);
    const scope = connection.id + selected.id;
    let fullPage: SshFilePage | undefined;
    try {
      await withSftp(connection, async (s) => {
        action.signal.throwIfAborted();
        const task = { s, progress: file, action };
        if (work.kind === Kind.Upload) await upload(task, work.source, target.safeReplace === false);
        else if (work.kind === Kind.Download) {
          await download(task, work.folder, work.name);
          if (manual && work.local && file.local) file.local = join(work.local, file.local);
        } else if (work.kind === Kind.Edit) {
          if ('oldText' in work.edit) {
            action.record.edit = { oldText: work.edit.oldText, newText: work.edit.newText };
            action.progress(true);
          }
          const actual = await editText(task, scope, work.edit, target.safeReplace === false);
          if (manual) fullPage = actual;
          else action.record.page = firstPage(actual);
          if (file.conflict) {
            if ('oldText' in work.edit && action.record.page) {
              const original = selected.readPage(work.edit.version, file.path, work.edit.oldText);
              action.record.edit = conflictDiff(original, action.record.page, work.edit) ?? action.record.edit;
            }
            throw fileProblem('The remote text changed. Review the latest file and diff before another edit.');
          }
        } else {
          const page = await browse(s, file.path, work.kind === Kind.List, work.cursor, action.signal, {
            scope,
            forEdit: work.forEdit,
          });
          action.signal.throwIfAborted();
          action.record.page = page;
          file.completed = 1;
        }
      });
      return {
        ...action.finish(SshState.Completed),
        server,
        file,
        page: fullPage ?? action.record.page,
      };
    } catch (e) {
      const state = !connection.active ? SshState.Unknown : action.signal.aborted ? SshState.Stopped : SshState.Failed;
      const error = e instanceof Error ? e.message : String(e);
      action.record.error = error;
      return { ...action.finish(state), server, file, error, page: fullPage ?? action.record.page };
    }
  } finally {
    if (work.kind === Kind.Upload && 'file' in work.source) await work.source.file.close();
    if (work.kind === Kind.Download) work.folder.release?.();
  }
}

export function personalFiles(
  deps: ActivityDeps,
  describe: (id: string) => SshServerDTO,
  connection: (id: string) => SshConnection,
  selected: (ref: { conversationId: string; serverId: string }) => Selection,
) {
  const transfers = new Map<string, Selection>();
  function check(id: string, connectionId: string) {
    const current = connection(id);
    if (current.id !== connectionId) throw new AppError(ErrorCode.SshTargetChanged, 'The selected connection changed');
    return current;
  }
  function recent(id: string) {
    const active = transfers.get(id);
    if (active) return active;
    const own = selection({ serverId: id, conversationId: 'personal' }, deps, true);
    transfers.set(id, own);
    return own;
  }
  function forget(id: string) {
    transfers.get(id)?.remove();
    transfers.delete(id);
  }
  function manual(id: string, connectionId: string, conversationId?: string) {
    const current = check(id, connectionId);
    const server = describe(id);
    return {
      selected: conversationId ? selected({ conversationId, serverId: id }) : recent(id),
      manual: true,
      connection: current,
      target: { ...server, directory: server.initialDirectory, safeReplace: server.safeReplace ?? undefined },
    };
  }
  return {
    saveText({ id, connectionId, conversationId, path, version, text }: SshSaveText) {
      return runFile(manual(id, connectionId, conversationId), path, { kind: Kind.Edit, edit: { version, text } });
    },
    async browse({
      id,
      connectionId,
      path,
      directory,
      cursor,
      fullText,
      conversationId,
    }: SshBrowse): Promise<SshFilePage> {
      const context = manual(id, connectionId, conversationId);
      const scope = context.connection.id + context.selected.id;
      const location = remotePath(describe(id).initialDirectory, path);
      try {
        return await withSftp(context.connection, (s) =>
          browse(s, location, directory, cursor, undefined, { scope, fullText }),
        );
      } catch (e) {
        if (e instanceof AppError) throw e;
        throw fileProblem(e instanceof Error ? e.message : String(e));
      }
    },
    async transfer({ id, connectionId, conversationId, localPath, path, kind }: SshPersonalTransfer) {
      const remote = manual(id, connectionId, conversationId);
      if (!isAbsolute(localPath)) throw fileProblem('Choose a local file or folder');
      const absolute = await realpath(localPath).catch(() => {
        throw fileProblem('Reselect a local file or folder');
      });
      if (kind === Kind.Upload) {
        const directory = (await stat(absolute)).isDirectory();
        const source = directory ? { directory: absolute } : await openLocalFile(absolute);
        return runFile(remote, path, { kind, source, local: localPath });
      }
      if (!(await stat(absolute)).isDirectory()) throw fileProblem('Choose a download folder');
      return runFile(remote, path, { kind, folder: localDestination(absolute), local: localPath });
    },
    output: (id: string) => {
      describe(id);
      return recent(id).output();
    },
    stop: ({ id, operationId }: { id: string; operationId: string }) => transfers.get(id)?.stop(operationId),
    count: (id: string) => activeTransfers(transfers.get(id)),
    forget,
    dispose() {
      for (const id of transfers.keys()) forget(id);
    },
  };
}
