import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { listWorktrees } from './git.worktrees.ts';

/**
 * Serialises the git operations of one repository that change refs or its worktree list (D37: without it, concurrent
 * `git worktree add` corrupts worktree metadata). Operations on different repositories run in parallel.
 */
export function createRepoLocks() {
  /** Per repository: the end of its queue, which never rejects. */
  const tails = new Map<string, Promise<void>>();

  return {
    async run<T>(directory: string, operation: () => Promise<T>): Promise<T> {
      // 按项目登记的 linked worktree 也共享 refs，用 Git 列出的第一棵树归并它的锁。
      const repoPath = lstatSync(join(directory, '.git'), { throwIfNoEntry: false })?.isFile()
        ? ((await listWorktrees(directory))[0]?.path ?? directory)
        : directory;
      const result = (tails.get(repoPath) ?? Promise.resolve()).then(operation);
      const tail = result.then(
        () => undefined,
        () => undefined,
      );
      tails.set(repoPath, tail);
      void tail.then(() => {
        if (tails.get(repoPath) === tail) tails.delete(repoPath);
      });
      return result;
    },
  };
}
export type RepoLocks = ReturnType<typeof createRepoLocks>;
