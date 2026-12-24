import { AppError, type ArtifactVersion, ErrorCode } from '@aw/shared';
import {
  branchExists,
  type GitNetwork,
  isAncestor,
  mergeBase,
  originEnv,
  type RepoLocks,
  runGit,
} from '../git/index.ts';
import { assertReviewedDocument } from './delivery.merge.ts';

export type OriginBranchInput = { repoPath: string; branch: string; authorization: string; network: GitNetwork };

/** Pushes the task branch to `origin` for a pull request (09 §7), under the repository lock; never forced. */
export async function pushBranch(
  locks: RepoLocks,
  input: OriginBranchInput & {
    targetBranch: string;
    revalidate?: () => Promise<void>;
    reviewedDocuments?: NonNullable<ArtifactVersion['repository']>[] | undefined;
  },
): Promise<{ diffBase: string; diffHead: string }> {
  const ref = `refs/heads/${input.branch}`;
  return locks.run(input.repoPath, async () => {
    const cwd = input.repoPath;
    const diffHead = (await runGit(['rev-parse', '--verify', `${ref}^{commit}`], { cwd })).stdout.trim();
    for (const document of input.reviewedDocuments ?? []) await assertReviewedDocument(cwd, diffHead, document);
    const diffBase = await mergeBase(cwd, `refs/heads/${input.targetBranch}`, diffHead);
    await input.revalidate?.();
    await runGit(['push', '--quiet', 'origin', `${diffHead}:${ref}`], {
      cwd,
      env: originEnv(input.network, input.authorization),
    });
    return { diffBase, diffHead };
  });
}

/**
 * Brings the local task branch up to the pull request's branch on `origin` before the AI revises it (21 §4.1):
 * reviewers may have committed suggestions there. Recreated when deleted locally, fast-forwarded when behind, kept
 * when ahead (an earlier push failed); BRANCH_DIVERGED, with nothing changed, when both have commits of their own.
 */
export async function syncBranchFromOrigin(input: OriginBranchInput, beforeUpdate: () => Promise<void>): Promise<void> {
  const ref = `refs/heads/${input.branch}`;
  const cwd = input.repoPath;
  // 调用者持有恢复工作树的仓库锁。网络等待可能跨过用户本地的一次检出。
  await runGit(['fetch', '--quiet', 'origin', ref], { cwd, env: originEnv(input.network, input.authorization) });
  const remote = (await runGit(['rev-parse', '--verify', 'FETCH_HEAD^{commit}'], { cwd })).stdout.trim();
  if (!(await branchExists(cwd, input.branch))) {
    await beforeUpdate();
    await runGit(['update-ref', ref, remote, ''], { cwd });
    return;
  }
  const local = (await runGit(['rev-parse', '--verify', `${ref}^{commit}`], { cwd })).stdout.trim();
  if (await isAncestor(cwd, remote, local)) return;
  if (!(await isAncestor(cwd, local, remote))) {
    throw new AppError(ErrorCode.BranchDiverged, 'The task branch and its pull request branch have diverged', {
      branch: input.branch,
    });
  }
  await beforeUpdate();
  await runGit(['update-ref', ref, remote, local], { cwd });
}
