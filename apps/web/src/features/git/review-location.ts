import { type GitReviewDTO, GitReviewTarget, type GitReviewTargetInput } from '@aw/shared';

/** Search params of the workbench page (`/git/:projectId`) that show a review. */
export type ReviewSearch =
  | { view: 'changes'; tab: 'review'; review: string }
  | { view: 'commits'; sha: string; parent?: number; tab: 'review'; review: string }
  | { view: 'review'; review: string };

/** 只有项目主目录的未登记审查可以和当前改动并排。工作区报告从自己的取证接口打开差异。 */
export function reviewSearch(review: GitReviewDTO): ReviewSearch {
  switch (review.target) {
    case GitReviewTarget.Worktree:
      if (review.workspaceId !== undefined) return { view: 'review', review: review.id };
      return { view: 'changes', tab: 'review', review: review.id };
    case GitReviewTarget.Commit:
      return {
        view: 'commits',
        sha: review.to ?? review.from,
        ...(review.parent === null || review.parent === 1 ? {} : { parent: review.parent }),
        tab: 'review',
        review: review.id,
      };
    case GitReviewTarget.Branch:
    case GitReviewTarget.Compare:
    case GitReviewTarget.Range:
      return { view: 'review', review: review.id };
  }
}

/** What reviewing again looks at: the same diff, a merge commit against the same parent. */
export function reviewTarget(review: GitReviewDTO): GitReviewTargetInput {
  switch (review.target) {
    case GitReviewTarget.Worktree:
      return review.workspaceId === undefined
        ? { kind: review.target }
        : { kind: review.target, workspaceId: review.workspaceId };
    case GitReviewTarget.Commit:
      return {
        kind: review.target,
        sha: review.to ?? review.from,
        ...(review.parent === null ? {} : { parent: review.parent }),
      };
    case GitReviewTarget.Branch:
      return { kind: review.target, branch: review.label };
    case GitReviewTarget.Compare:
    case GitReviewTarget.Range:
      return { kind: review.target, from: review.from, to: review.to ?? review.from };
  }
}
