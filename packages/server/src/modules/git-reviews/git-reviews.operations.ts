import {
  exportGitReviewOp,
  getGitReviewOp,
  gitDraftCommitMessageOp,
  listGitReviewsOp,
  readGitReviewEvidenceOp,
  setGitReviewPermissionModeOp,
  startGitReviewOp,
  stopGitReviewOp,
  updateGitFindingStatusOp,
} from '@aw/shared';
import { implement } from '../../core/operations/operations.ts';
import type { CommitDrafts } from './git-reviews.drafts.ts';
import type { GitReviewsService } from './git-reviews.service.ts';

export function gitReviewOperations(reviews: GitReviewsService, drafts: CommitDrafts) {
  return [
    implement(startGitReviewOp, ({ id, target, focus, permissionMode }, execution) =>
      reviews.start(id, target, focus, execution, permissionMode),
    ),
    implement(setGitReviewPermissionModeOp, ({ reviewId, permissionMode }) =>
      reviews.setPermissionMode(reviewId, permissionMode),
    ),
    implement(listGitReviewsOp, ({ id, to }) => ({ items: reviews.list(id, to) })),
    implement(getGitReviewOp, ({ reviewId }) => reviews.detail(reviewId)),
    implement(readGitReviewEvidenceOp, ({ reviewId, path, side }) => reviews.evidence(reviewId, path, side)),
    implement(updateGitFindingStatusOp, ({ reviewId, findingId, status }) =>
      reviews.updateFindingStatus(reviewId, findingId, status),
    ),
    implement(exportGitReviewOp, ({ reviewId, targetDir, overwrite }) =>
      reviews.export(reviewId, targetDir, overwrite),
    ),
    implement(stopGitReviewOp, ({ reviewId }) => reviews.stop(reviewId)),
    implement(gitDraftCommitMessageOp, ({ id, from, to, checkout }) =>
      drafts.draft(id, from === undefined || to === undefined ? undefined : { from, to }, checkout),
    ),
  ];
}
