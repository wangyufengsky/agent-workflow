import { AppError, ErrorCode } from '@aw/shared';
import type { Logger } from '../../core/logger.ts';
import { checkoutIdentity, matchesLinkedCheckout, registeredCheckoutIdentity } from '../git/index.ts';
import type { ProjectsService } from '../projects/index.ts';
import type { createWorktreesRepo, Worktree } from './worktrees.repo.ts';

export const comparisonSnapshotPath = (worktree: Pick<Worktree, 'path' | 'taskId'>) =>
  `${worktree.path}-${worktree.taskId}-old`;

export type TaskCheckout = { projectId: string; repository: string; oldCommit: string | null };

export function isCurrentCheckout(worktree: Worktree, expected: TaskCheckout | undefined) {
  return (
    expected?.projectId === worktree.projectId &&
    worktree.identity !== null &&
    checkoutIdentity(worktree.path) === worktree.identity &&
    matchesLinkedCheckout(expected.repository, worktree.path, { branch: worktree.branch }) &&
    (worktree.oldRepoPath === null ||
      (worktree.oldIdentity !== null &&
        checkoutIdentity(comparisonSnapshotPath(worktree)) === worktree.oldIdentity &&
        matchesLinkedCheckout(worktree.oldRepoPath, comparisonSnapshotPath(worktree), {
          detached: expected.oldCommit,
        })))
  );
}

export function assertCurrentCheckout(worktree: Worktree, expected: TaskCheckout | undefined) {
  if (!isCurrentCheckout(worktree, expected))
    throw new AppError(ErrorCode.AssistantWorkspaceUnavailable, 'The task checkout is unavailable', {
      taskId: worktree.taskId,
    });
}

export type RecoveryAccess = {
  projects: Pick<ProjectsService, 'getRepository' | 'hasDirectory' | 'list'>;
  hasWorkspace(path: string): boolean;
};

// 老版本没有目录身份。仅凭路径或 .git 存在不能接管，须由两端 Git 登记和当前检出共同证明归属。
async function legacyIdentity(access: RecoveryAccess, projectId: string, path: string, branch: string | null) {
  const { projects, hasWorkspace } = access;
  const repository = projects.getRepository(projectId).repoPath;
  const available = () => !projects.hasDirectory(path) && !hasWorkspace(path);
  if (!available()) return null;
  const identity = await registeredCheckoutIdentity(repository, path, branch);
  return available() && projects.getRepository(projectId).repoPath === repository ? identity : null;
}

export async function recoverIdentities(
  repo: ReturnType<typeof createWorktreesRepo>,
  access: RecoveryAccess,
  log: Logger,
  taskCheckouts: (ids: readonly string[]) => ReadonlyMap<string, TaskCheckout>,
) {
  const unverified = repo.unverified();
  if (!unverified.length) return;
  const expected = taskCheckouts(unverified.map((row) => row.taskId));
  for (const row of unverified) {
    let { identity, oldIdentity } = row;
    try {
      if (identity === null) identity = await legacyIdentity(access, row.projectId, row.path, row.branch);
      if (row.oldRepoPath && oldIdentity === null) {
        const old = access.projects.list().find((project) => project.repoPath === row.oldRepoPath);
        if (old) oldIdentity = await legacyIdentity(access, old.id, comparisonSnapshotPath(row), null);
      }
      assertCurrentCheckout({ ...row, identity, oldIdentity }, expected.get(row.taskId));
    } catch (error) {
      // 一个不可用的仓库不能阻止其他任务恢复。保留旧行与已保存的结果，之后的真实访问仍需验明身份。
      const code = error instanceof AppError ? error.code : 'unavailable';
      log.warn({ taskId: row.taskId, code }, 'could not verify a legacy task checkout');
      continue;
    }
    repo.recordIdentities(row.id, {
      ...(row.identity === null && identity && { identity }),
      ...(row.oldRepoPath !== null && row.oldIdentity === null && oldIdentity && { oldIdentity }),
    });
  }
}
