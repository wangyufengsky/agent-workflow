import { relative } from 'node:path';
import { AppError, DevelopmentWorkspaceKind, ErrorCode, type ProjectDTO } from '@aw/shared';
import type { ResolveCheckout, ResolvedCheckout } from '../git/index.ts';
import type { Review } from './git-reviews.repo.ts';

type Origin = Pick<Review, 'projectId' | 'checkout' | 'fromSha' | 'toSha'>;

/** 只记录已核验的来源。基准在 from_sha，目录在本次尝试，不在报告里重复保存路径。 */
export function reviewCheckout(
  project: ProjectDTO,
  source: ResolvedCheckout,
  workspaceId?: string,
): NonNullable<Review['checkout']> {
  return {
    version: 1,
    identity: source.identity,
    branch: source.branch,
    kind:
      workspaceId && relative(project.repoPath, source.directory) !== ''
        ? DevelopmentWorkspaceKind.Isolated
        : DevelopmentWorkspaceKind.Direct,
    workspaceId,
  };
}

/** 启动及交付时核对已选范围。历史复查允许同分支新提交，由差异检查如实标记为已变化。 */
export async function resolveReviewCheckout(
  resolve: ResolveCheckout,
  review: Origin,
  directory: string,
  phase: 'dispatch' | 'history',
): Promise<ResolvedCheckout> {
  const { projectId, checkout, fromSha, toSha } = review;
  const source = await resolve(projectId, checkout?.workspaceId);
  if (
    source.directory !== directory ||
    (checkout && source.identity !== checkout.identity) ||
    (toSha === null &&
      (source.head === null ||
        (checkout && source.branch !== checkout.branch) ||
        (phase === 'dispatch' && source.head !== fromSha)))
  ) {
    throw new AppError(ErrorCode.AssistantWorkspaceUnavailable, 'The review checkout changed', {
      id: checkout?.workspaceId ?? projectId,
    });
  }
  return source;
}

/** 释放、替换、失去读取权限时仅停用现状核对，不影响保存的报告和冻结提交。 */
export async function inspectWorktree(resolve: ResolveCheckout, review: Origin, directory: string) {
  try {
    return await resolveReviewCheckout(resolve, review, directory, 'history');
  } catch (err) {
    if (
      err instanceof AppError &&
      (err.code === ErrorCode.AssistantWorkspaceUnavailable ||
        err.code === ErrorCode.AssistantWorkspaceBusy ||
        err.code === ErrorCode.ProjectPathNotGitRepo ||
        err.code === ErrorCode.ProjectPathNoGit)
    )
      return undefined;
    throw err;
  }
}
