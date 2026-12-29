import { readdir, realpath, stat } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { insideDir } from '../../core/output-path.ts';
import { openLocalFile } from '../attachments/index.ts';
import { absolutePath, ack, existing, fileProblem, remoteEntries, remoteReal, remoteStat } from './ssh.sftp.ts';
import { type Destination, receiveFile, type SourceFile, sendFile, type Transfer } from './ssh.transfer.ts';

export type UploadSource =
  | SourceFile
  | { directory: string; visible?: (path: string, directory: boolean) => Promise<boolean> };

function skip({ progress }: Transfer, path: string) {
  progress.skipped ??= [];
  progress.skipped.push(path);
}
function safeName(name: string) {
  return !!name && name !== '.' && name !== '..' && name.toLowerCase() !== '.git' && !/[\\/\0]/.test(name);
}

/** 只跟随所选目录内的链接。以当前祖先链识别环，保留同级的合法别名。 */
export async function upload(t: Transfer, source: UploadSource, allowDirect: boolean) {
  const { s, progress, action } = t;
  if ('file' in source) {
    progress.totalBytes = source.sizeBytes;
    return sendFile(t, progress.path, source, allowDirect);
  }
  const root = await realpath(source.directory);
  const ancestors = new Set<string>();
  async function walk(dir: string, relative: string) {
    const target = posix.join(progress.path, relative);
    action.signal.throwIfAborted();
    const prior = await existing(s, target);
    if (!prior) await ack((cb) => s.mkdir(target, cb));
    else if (!prior.isDirectory()) throw fileProblem('Destination is not a directory');
    ancestors.add(dir);
    for (const child of await readdir(dir, { withFileTypes: true })) {
      action.signal.throwIfAborted();
      const name = posix.join(relative, child.name);
      if (!safeName(child.name)) {
        skip(t, name);
        continue;
      }
      const file = join(dir, child.name);
      const real = child.isSymbolicLink() ? await realpath(file).catch(() => null) : file;
      if (!real || !insideDir(root, real) || ancestors.has(real)) {
        skip(t, name);
        continue;
      }
      const info = child.isSymbolicLink() ? await stat(real) : child;
      if (
        (!info.isDirectory() && !info.isFile()) ||
        (sourceVisible && !(await sourceVisible(name, info.isDirectory())))
      ) {
        skip(t, name);
        continue;
      }
      if (info.isDirectory()) {
        await walk(real, name);
        continue;
      }
      const opened = await openLocalFile(real);
      progress.current = name;
      try {
        await sendFile(t, posix.join(progress.path, name), opened, allowDirect);
      } finally {
        await opened.file.close();
      }
    }
    ancestors.delete(dir);
  }
  const sourceVisible = source.visible;
  await walk(root, '');
  progress.totalBytes = progress.bytes;
}

export async function download(t: Transfer, folder: Destination, requested?: string) {
  const { s, progress, action } = t;
  const path = await absolutePath(s, progress.path);
  progress.path = path;
  const info = await remoteStat(s, path);
  const name = requested ?? posix.basename(path);
  if (!safeName(name)) throw fileProblem('Specify a valid local filename');
  if (info.isFile()) {
    progress.totalBytes = info.size;
    progress.local = name;
    action.progress(true);
    progress.local = await receiveFile(t, path, info.size, name, folder);
    return;
  }
  if (!info.isDirectory()) throw fileProblem('Expected a file or directory');
  // 显式选择的远端软链目录先解到真实根，路径展示仍保留用户选择。
  const root = await remoteReal(s, path);
  const ancestors = new Set<string>();
  const prefix = folder.directory(name);
  progress.local = prefix;
  async function walk(dir: string, relative: string) {
    ancestors.add(dir);
    for (const { filename, attrs } of await remoteEntries(s, dir)) {
      action.signal.throwIfAborted();
      const child = posix.join(relative, filename);
      if (!safeName(filename)) {
        skip(t, child);
        continue;
      }
      const entry = posix.join(dir, filename);
      const real = attrs.isSymbolicLink() ? await remoteReal(s, entry).catch(() => null) : entry;
      if (
        !real ||
        !posix
          .relative(root, real)
          .split('/')
          .every((p) => p !== '..') ||
        ancestors.has(real)
      ) {
        skip(t, child);
        continue;
      }
      const info = attrs.isSymbolicLink() ? await remoteStat(s, real) : attrs;
      const local = join(prefix, child);
      if (info.isDirectory()) {
        folder.directory(local);
        await walk(real, child);
      } else if (info.isFile()) {
        progress.current = child;
        action.progress(true);
        await receiveFile(t, posix.join(path, child), info.size, local, folder);
      } else skip(t, child);
    }
    ancestors.delete(dir);
  }
  await walk(root, '');
  progress.totalBytes = progress.bytes;
}
