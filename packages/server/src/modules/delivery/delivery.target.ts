import { mkdtemp, readdir, realpath, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppError, ErrorCode } from '@aw/shared';
import {
  checkoutIdentity,
  listWorktrees,
  matchesCheckoutHead,
  matchesLinkedCheckout,
  type RepoLocks,
  readStatus,
  runGit,
} from '../git/index.ts';

export type TargetCheckout = { commit: string; identity: string };

/** Where the target branch is checked out (normally the user's main worktree), if anywhere. */
export async function targetHolder(repoPath: string, targetBranch: string): Promise<string | undefined> {
  return (await listWorktrees(repoPath)).find((w) => w.branch === targetBranch)?.path;
}

/** worktree list 可能保留已被另一克隆替换的路径。项目本身也可能是链接检出，目标在主目录。 */
function assertTargetCheckout(repository: string, holder: string, branch: string, identity: string | null) {
  if (
    !identity ||
    identity !== checkoutIdentity(holder) ||
    !matchesCheckoutHead(holder, { branch }) ||
    (holder !== repository && !matchesLinkedCheckout(repository, holder) && !matchesLinkedCheckout(holder, repository))
  )
    throw new AppError(ErrorCode.AssistantWorkspaceUnavailable, 'The delivery target checkout changed', { branch });
  return identity;
}

/** 来源复核和 rebase 期间，外部 Git 可以切换目标分支、移动提交或留下新的暂存文件。 */
export async function assertTargetClean(
  repository: string,
  holder: string,
  targetBranch: string,
  expected?: { identity: string | null; commit?: string },
): Promise<TargetCheckout> {
  const identity = assertTargetCheckout(
    repository,
    holder,
    targetBranch,
    expected ? expected.identity : checkoutIdentity(holder),
  );
  const status = await readStatus(holder, { includeUntracked: true, readOnly: true });
  assertTargetCheckout(repository, holder, targetBranch, identity);
  if (
    !status.commit ||
    status.branch !== targetBranch ||
    (expected?.commit !== undefined && status.commit !== expected.commit)
  )
    throw new AppError(ErrorCode.AssistantWorkspaceUnavailable, 'The delivery target checkout changed', {
      branch: targetBranch,
    });
  if (!status.clean) {
    throw new AppError(ErrorCode.DeliveryTargetDirty, 'The target branch is checked out with uncommitted changes', {
      path: holder,
      branch: targetBranch,
      files: status.files.map((f) => f.path),
    });
  }
  return { identity, commit: status.commit };
}

/** 合并检出可能被用户接管。只有原目录、原分支且没有本地文件时才回收。 */
async function removeTemporaryTarget(repository: string, dir: string, branch: string, identity: string | null) {
  const owned = () =>
    identity !== null && checkoutIdentity(dir) === identity && matchesLinkedCheckout(repository, dir, { branch });
  if (!owned()) return;
  const changes = await runGit(['--no-optional-locks', 'status', '--porcelain', '--ignored', '--untracked-files=all'], {
    cwd: dir,
  });
  if (!changes.stdout && owned()) await runGit(['worktree', 'remove', '--', dir], { cwd: repository });
}

/** 锁内解析当前占用。业务检查可能异步等待，写入前按进入时的物理目录重读干净的目标提交。 */
export function inTargetWorktree<T>(
  locks: RepoLocks,
  repoPath: string,
  target: string,
  merge: (dir: string, checkout: TargetCheckout) => Promise<T>,
  options: {
    ready?: ((holder: string) => Promise<void>) | undefined;
    revalidate?: (() => Promise<void>) | undefined;
    acquireWrite?: ((directory: string) => () => void) | undefined;
  },
): Promise<T> {
  const { ready, revalidate, acquireWrite } = options;
  return locks.run(repoPath, async () => {
    await revalidate?.();
    const holder = await targetHolder(repoPath, target);
    const apply = async (dir: string, identity: string | null) => {
      await revalidate?.();
      const checkout = await assertTargetClean(repoPath, dir, target, { identity });
      return merge(dir, checkout);
    };
    if (holder !== undefined) {
      const identity = assertTargetCheckout(repoPath, holder, target, checkoutIdentity(holder));
      const release = acquireWrite?.(holder);
      try {
        await ready?.(holder);
        return await apply(holder, identity);
      } finally {
        release?.();
      }
    }
    const parent = await mkdtemp(join(await realpath(tmpdir()), 'aw-merge-'));
    const dir = join(parent, 'target');
    try {
      await runGit(['worktree', 'add', '--quiet', dir, target], { cwd: repoPath });
      const identity = checkoutIdentity(dir);
      try {
        return await apply(dir, identity);
      } finally {
        await removeTemporaryTarget(repoPath, dir, target, identity);
      }
    } finally {
      if (!(await readdir(parent)).length) await rmdir(parent);
    }
  });
}
