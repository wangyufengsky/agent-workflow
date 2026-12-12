import { randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { AppError, ErrorCode, type FileDiffDTO } from '@aw/shared';
import { z } from 'zod';
import { limitDiff, readStatus, runGit } from '../git/index.ts';

const version = z.object({ bytes: z.string(), mode: z.number() }).nullable();
export const editSchema = z.object({ path: z.string(), before: version, after: version, index: z.string() });
export type Edit = z.infer<typeof editSchema>;
type Version = z.infer<typeof version>;

export function same(a: Version, b: Version) {
  return a?.bytes === b?.bytes && a?.mode === b?.mode;
}
export function conflict(paths: string[]) {
  return new AppError(ErrorCode.AssistantHistoryConflict, 'File versions or history no longer match', { paths });
}

// 写入可能创建尚不存在的文件。检查每级父目录，不能让中途换上的链接把恢复引到仓库之外。
export function editPath(root: string, file: string): string | undefined {
  const local = relative(root, resolve(root, file));
  if (!local || isAbsolute(local)) return;
  let current = root;
  const parts = local.split(sep);
  for (const [i, part] of parts.entries()) {
    if (part === '..' || part.toLowerCase() === '.git') return;
    current = join(current, part);
    const info = lstatSync(current, { throwIfNoEntry: false });
    if (info && (i === parts.length - 1 ? !info.isFile() : !info.isDirectory())) return;
  }
  return parts.join('/');
}

export function versionAt(root: string, path: string): Version {
  if (editPath(root, path) !== path) throw conflict([path]);
  const file = join(root, path);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  return stat ? { bytes: readFileSync(file).toString('base64'), mode: stat.mode & 0o777 } : null;
}

export async function indexOfFile(cwd: string, path: string) {
  return (await runGit(['--literal-pathspecs', 'ls-files', '--stage', '-z', '--', path], { cwd })).stdout;
}

// 命令可能生成或改动任意文件。只检查 Git 认为有变化的路径，不把命令本身当成可逆的编辑。
export async function dirtyState(cwd: string) {
  const status = await readStatus(cwd, { readOnly: true, includeUntracked: 'all' });
  const state = new Map<string, string>();
  for (const { path, code } of status.files) {
    const info = lstatSync(join(cwd, path), { throwIfNoEntry: false, bigint: true });
    state.set(path, info ? `${code}:${info.size}:${info.mtimeNs}:${info.ino}` : code);
  }
  return state;
}

export function combineEdits(changes: Edit[], conflicts: Set<string>) {
  const files = new Map<string, Edit>();
  for (const entry of changes) {
    const old = files.get(entry.path);
    if (old && (!same(old.after, entry.before) || old.index !== entry.index)) conflicts.add(entry.path);
    files.set(entry.path, old ? { ...entry, before: old.before } : entry);
  }
  return Array.from(files.values()).filter((file) => !same(file.before, file.after));
}

export function replaceVersion(root: string, path: string, target: Version) {
  const file = join(root, path);
  if (!target) {
    rmSync(file);
    return;
  }
  mkdirSync(dirname(file), { recursive: true });
  const temp = join(dirname(file), `.aw-restore-${randomUUID()}`);
  try {
    writeFileSync(temp, Buffer.from(target.bytes, 'base64'), { flag: 'wx', mode: target.mode });
    chmodSync(temp, target.mode);
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

export async function editDiff(files: Edit[]): Promise<FileDiffDTO[]> {
  if (!files.length) return [];
  const cwd = await mkdtemp(join(tmpdir(), 'aw-diff-'));
  const result: FileDiffDTO[] = [];
  try {
    for (const { path, before, after } of files) {
      if (before) await writeFile(join(cwd, 'old'), Buffer.from(before.bytes, 'base64'));
      if (after) await writeFile(join(cwd, 'new'), Buffer.from(after.bytes, 'base64'));
      const { stdout } = await runGit(
        [
          'diff',
          '--no-index',
          '--no-ext-diff',
          '--no-textconv',
          '--',
          before ? 'old' : '/dev/null',
          after ? 'new' : '/dev/null',
        ],
        { cwd, okExitCodes: [0, 1], verbatim: true },
      );
      const hunk = stdout.indexOf('\n@@');
      const diff =
        hunk === -1
          ? stdout
          : `--- ${before ? 'a/' + path : '/dev/null'}\n+++ ${after ? 'b/' + path : '/dev/null'}${stdout.slice(hunk)}`;
      result.push(limitDiff(path, diff));
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
  return result;
}
