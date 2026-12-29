import { randomUUID } from 'node:crypto';
import { renameSync } from 'node:fs';
import { type FileHandle, open, unlink } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { type SshFileProgress, SshWriteMode } from '@aw/shared';
import type { SFTPWrapper } from 'ssh2';
import type { SshAction } from './ssh.activities.ts';
import { canReplace } from './ssh.client.ts';
import { ack, closeRemote, existing, fileProblem, openRemote, readRemote, request } from './ssh.sftp.ts';

export type SourceFile = { file: FileHandle; sizeBytes: number };
export type Destination = {
  staging: string;
  directory: (name: string) => string;
  newFile: (relativePath: string) => { path: string; absolutePath: string };
  record?: (path: string, remotePath: string) => void;
  release?: () => void;
};
export type Transfer = { s: SFTPWrapper; action: SshAction; progress: SshFileProgress };

const CHUNK = 128 * 1024;

/** 一块收到写回执才读下一块。chunk 有上限，文件没有。 */
export async function sendFile(
  { s, action, progress }: Transfer,
  path: string,
  source: SourceFile | Buffer,
  allowDirect: boolean,
  verify?: () => Promise<void>,
) {
  const old = await existing(s, path);
  if (verify && !old) throw fileProblem('The remote file was removed. Read it again.');
  if (old && !old.isFile()) throw fileProblem('Expected a regular destination file');
  const mode = !old ? SshWriteMode.Create : canReplace(s) ? SshWriteMode.Replace : SshWriteMode.Overwrite;
  if (mode === SshWriteMode.Overwrite && !allowDirect)
    throw fileProblem('The server no longer advertises safe replacement. Request a new transfer.');
  progress.mode = mode;
  action.progress(true);
  const target = mode === SshWriteMode.Replace ? posix.join(posix.dirname(path), `.aw-${randomUUID()}.part`) : path;
  const direct = mode === SshWriteMode.Overwrite;
  if (direct) await verify?.();
  action.signal.throwIfAborted();
  // 只有成功独占创建的文件才归本次操作清理。
  const h = await request<Buffer>((cb) => s.open(target, direct ? 'w' : 'wx', old ? old.mode & 0o777 : 0o644, cb));
  try {
    try {
      const size = Buffer.isBuffer(source) ? source.length : source.sizeBytes;
      const buffer = Buffer.alloc(Math.min(CHUNK, size));
      for (let offset = 0; offset < size; ) {
        action.signal.throwIfAborted();
        const len = Math.min(buffer.length, size - offset);
        const bytes = Buffer.isBuffer(source) ? source.subarray(offset, offset + len) : buffer;
        const n = Buffer.isBuffer(source) ? len : (await source.file.read(bytes, 0, len, offset)).bytesRead;
        if (!n) throw fileProblem('The local file changed during upload');
        action.signal.throwIfAborted();
        await ack((cb) => s.write(h, bytes, 0, n, offset, cb));
        progress.bytes += n;
        offset += n;
        action.progress();
      }
      // 同目录暂存的编辑稿也会受远端 umask 影响，替换前还原普通权限位。
      if (old && !direct && verify) await ack((cb) => s.fchmod(h, old.mode & 0o777, cb));
    } finally {
      await closeRemote(s, h);
    }
    action.signal.throwIfAborted();
    if (mode === SshWriteMode.Replace) {
      await verify?.();
      action.signal.throwIfAborted();
      await ack((cb) => s.ext_openssh_rename(target, path, cb));
    }
    progress.completed++;
  } catch (error) {
    if (direct) progress.incomplete = true;
    else
      await ack((cb) => s.unlink(target, cb)).catch(() => {
        progress.cleanupPath = target;
      });
    throw error;
  }
}

export async function receiveFile(
  { s, action, progress }: Transfer,
  path: string,
  size: number,
  name: string,
  folder: Destination,
) {
  const temporary = join(folder.staging, `.aw-${randomUUID()}.part`);
  const h = await openRemote(s, path);
  let owned = false;
  try {
    try {
      const out = await open(temporary, 'wx', 0o600);
      owned = true;
      try {
        const bytes = Buffer.alloc(Math.min(CHUNK, size));
        for (let offset = 0; offset < size; ) {
          action.signal.throwIfAborted();
          const n = await readRemote(s, h, bytes, Math.min(bytes.length, size - offset), offset);
          if (!n) throw fileProblem('The remote file changed during download');
          await out.writeFile(bytes.subarray(0, n));
          offset += n;
          progress.bytes += n;
          action.progress();
        }
      } finally {
        await out.close();
      }
    } finally {
      await closeRemote(s, h);
    }
    action.signal.throwIfAborted();
    const target = folder.newFile(name);
    renameSync(temporary, target.absolutePath);
    owned = false;
    folder.record?.(target.path, path);
    progress.completed++;
    return target.path;
  } finally {
    if (owned)
      await unlink(temporary).catch(() => {
        progress.cleanupPath = temporary;
      });
  }
}
