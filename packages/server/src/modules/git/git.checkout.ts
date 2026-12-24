import { realpathSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { AppError, ErrorCode } from '@aw/shared';
import { runGit } from './git.cli.ts';
import { branchExists, resolveCommit } from './git.queries.ts';

/** 根目录和 .git 控制项都属于本次登记，路径解析到别处时无效。 */
export function checkoutIdentity(dir: string) {
  const root = statSync(dir, { throwIfNoEntry: false, bigint: true });
  if (!root?.isDirectory()) return null;
  const git = statSync(join(dir, '.git'), { throwIfNoEntry: false, bigint: true });
  if (!git || relative(dir, realpathSync(dir)) !== '') return null;
  return `${root.dev}:${root.ino}:${git.dev}:${git.ino}`;
}

/** 工作树的瞬时事实。只有解析器可把项目与工作区 ID 转为可执行的目录。 */
export type ResolvedCheckout = {
  directory: string;
  identity: string;
  isolated: boolean;
  managedBranch?: string | null;
  branch: string | null;
  head: string | null;
};

export type ResolveCheckout = (projectId: string, workspaceId?: string) => Promise<ResolvedCheckout>;

/** 只读查询按实际检出解释，受管隔离树写入要求仍在原分支，不能通过检出命令更换归属。 */
export function assertWritableCheckout(target: ResolvedCheckout, changesBranch: boolean) {
  if (target.isolated && (changesBranch || target.managedBranch !== target.branch))
    throw new AppError(
      ErrorCode.AssistantWorkspaceUnavailable,
      'Keep the managed branch intact. Open another development workspace to switch or pull.',
    );
}

/** 同一分支有短名和完整名。明确的本地分支优先于同名标签，HEAD 按发起目录解释。 */
export async function mergeSource(directory: string, source: string) {
  if (await branchExists(directory, source))
    return { branch: source, sha: await resolveCommit(directory, 'refs/heads/' + source) };
  const symbolic = await runGit(
    ['rev-parse', '--verify', '--quiet', '--symbolic-full-name', '--end-of-options', source],
    { cwd: directory, okExitCodes: [0, 1, 128] },
  );
  const ref = symbolic.stdout.trim();
  const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : undefined;
  return { branch, sha: await resolveCommit(directory, source) };
}
