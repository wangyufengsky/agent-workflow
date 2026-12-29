import { relative, sep } from 'node:path';
import { AppError, ErrorCode } from '@aw/shared';
import { locateRepoFile } from '../../core/repo-files.ts';
import { runGit } from '../git/index.ts';
export const invalid = (path: string, reason: string) =>
  new AppError(ErrorCode.AttachmentSourceInvalid, 'The workspace file is unavailable', { path, reason });

export async function ignored(cwd: string, paths: string[]) {
  if (!paths.length) return new Set<string>();
  const { stdout } = await runGit(['check-ignore', '--stdin', '-z'], {
    cwd,
    input: `${paths.join('\0')}\0`,
    okExitCodes: [0, 1],
  });
  return new Set(stdout.split('\0').filter(Boolean));
}

export async function locate(cwd: string, path: string, kind: 'directory' | 'file') {
  const entry = await locateRepoFile(cwd, path, kind);
  if (typeof entry === 'string') throw invalid(path, entry);
  if (path !== entry.relativePath) throw invalid(path, 'outside');
  if (path) {
    // 链接目标也必须在可见文件范围内；先由 locateRepoFile 核对根目录。
    const target = relative(cwd, entry.real).split(sep).join('/');
    if ((await ignored(cwd, [...new Set([path, target])])).size) throw invalid(path, 'ignored');
  }
  return entry;
}
