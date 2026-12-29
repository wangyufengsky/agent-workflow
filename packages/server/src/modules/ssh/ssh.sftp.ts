import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { AppError, ATTACHMENT_READ_MAX_CHARS, DIFF_FILE_MAX_BYTES, ErrorCode, type SshFilePage } from '@aw/shared';
import type { Callback, FileEntryWithStats, SFTPWrapper, Stats } from 'ssh2';
import { utf8Page } from '../attachments/index.ts';
import { disconnected, type SshConnection } from './ssh.client.ts';

export const sftpUnavailable = () =>
  new AppError(ErrorCode.SshSftpUnavailable, 'SFTP is unavailable. Shell access is independent.');
export const fileProblem = (message: string) => new AppError(ErrorCode.SshFileFailed, message);
export const request = <T>(start: (cb: (err: Error | undefined, result: T) => void) => void) =>
  new Promise<T>((ok, fail) => start((err, result) => (err ? fail(err) : ok(result))));
export const ack = (start: (cb: Callback) => void) =>
  new Promise<void>((ok, fail) => start((err) => (err ? fail(err) : ok())));

export async function withSftp<T>(connection: SshConnection, run: (sftp: SFTPWrapper) => Promise<T>) {
  if (!connection.active) throw disconnected();
  if (!connection.sftp) throw sftpUnavailable();
  const session = await request<SFTPWrapper>((cb) => connection.client.sftp(cb));
  try {
    return await run(session);
  } finally {
    session.end();
  }
}

export const remotePath = (dir: string, path: string) => (posix.isAbsolute(path) ? path : posix.join(dir || '.', path));
export const remoteReal = (s: SFTPWrapper, path: string) => request<string>((cb) => s.realpath(path, cb));
// 登录目录下的相对路径也要能取到实际文件名。保留用户显式选择的软链名。
export async function absolutePath(s: SFTPWrapper, path: string) {
  return posix.isAbsolute(path) ? path : posix.join(await remoteReal(s, '.'), path);
}
export const remoteStat = (s: SFTPWrapper, path: string) => request<Stats>((cb) => s.stat(path, cb));
export async function existing(s: SFTPWrapper, path: string) {
  try {
    return await request<Stats>((cb) => s.lstat(path, cb));
  } catch (e) {
    if (e instanceof Error && 'code' in e && e.code === 2) return undefined;
    throw e;
  }
}
export const openRemote = (s: SFTPWrapper, path: string) => request<Buffer>((cb) => s.open(path, 'r', cb));
export const closeRemote = (s: SFTPWrapper, h: Buffer) => ack((cb) => s.close(h, cb));
export const readRemote = (s: SFTPWrapper, h: Buffer, buf: Buffer, len: number, position: number) =>
  request<number>((cb) => s.read(h, buf, 0, len, position, cb));
export const remoteEntries = (s: SFTPWrapper, path: string) =>
  request<FileEntryWithStats[]>((cb) => s.readdir(path, cb));

const info = (attrs: Stats) => ({ size: attrs.size, modifiedAt: attrs.mtime * 1000 });
const PAGE = 100;
export async function browse(
  s: SFTPWrapper,
  path: string,
  directory: boolean,
  cursor = 0,
  signal?: AbortSignal,
  edit?: { scope: string; fullText?: boolean | undefined; forEdit?: boolean | undefined },
): Promise<SshFilePage> {
  path = await absolutePath(s, path);
  const attrs = await remoteStat(s, path);
  const base = { path, ...info(attrs) };
  signal?.throwIfAborted();
  if (directory) {
    if (!attrs.isDirectory()) throw fileProblem('Expected a remote directory');
    const all = await remoteEntries(s, path);
    const entries = all
      .sort(
        (a, b) => Number(b.attrs.isDirectory()) - Number(a.attrs.isDirectory()) || a.filename.localeCompare(b.filename),
      )
      .slice(cursor, cursor + PAGE);
    const items = await Promise.all(
      entries.map(async ({ filename: name, attrs }) => {
        const link = attrs.isSymbolicLink();
        const target = link ? await remoteStat(s, posix.join(path, name)).catch(() => attrs) : attrs;
        return { name, directory: target.isDirectory(), link, ...info(target) };
      }),
    );
    return {
      ...base,
      kind: 'directory',
      items,
      next: cursor + items.length < all.length ? cursor + items.length : null,
    };
  }
  if (!attrs.isFile()) throw fileProblem('Expected a regular remote file');
  if (cursor > attrs.size) throw fileProblem('Invalid byte cursor. Read again from the beginning.');
  if (edit?.fullText && (cursor || attrs.size > DIFF_FILE_MAX_BYTES))
    throw fileProblem('Open a complete UTF-8 file within the editor size limit.');
  // 普通分页只读所需范围。显式编辑长文本时才为整个文件取版本。
  const entire = !!(edit?.fullText || (edit?.forEdit && attrs.size <= DIFF_FILE_MAX_BYTES));
  const offset = entire ? 0 : cursor;
  const bytes = Buffer.alloc(entire ? attrs.size : Math.min(ATTACHMENT_READ_MAX_CHARS, attrs.size - cursor));
  const handle = await openRemote(s, path);
  try {
    for (let at = 0; at < bytes.length; ) {
      signal?.throwIfAborted();
      const n = await readRemote(s, handle, bytes.subarray(at), bytes.length - at, offset + at);
      if (!n) throw fileProblem('The file changed during the read.');
      at += n;
    }
  } finally {
    await closeRemote(s, handle);
  }
  try {
    const full = edit && offset === 0 && bytes.length === attrs.size;
    const version = full
      ? createHash('sha256')
          .update(JSON.stringify([edit.scope, path, attrs.mtime, attrs.mode]))
          .update(bytes)
          .digest('hex')
      : undefined;
    const slice = entire && !edit?.fullText ? bytes.subarray(cursor, cursor + ATTACHMENT_READ_MAX_CHARS) : bytes;
    if (full && slice.length < bytes.length) utf8Page(bytes, 0, attrs.size);
    const { text, next_cursor: next } = utf8Page(slice, cursor, attrs.size);
    return { ...base, kind: 'text', text, next, ...(version && { version }) };
  } catch (e) {
    if (e instanceof AppError && e.code === ErrorCode.AttachmentInvalidType)
      return { ...base, kind: 'binary', next: null };
    throw e;
  }
}
