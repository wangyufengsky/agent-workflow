import {
  DevelopmentWorkspaceKind,
  type GitReviewDTO,
  getGitReviewOp,
  listGitReviewsOp,
  stopGitReviewOp,
} from '@aw/shared';
import type { OperationImpl } from '../../core/operations/operations.ts';
import type { GitReviewsService } from '../git-reviews/index.ts';
import { denied } from './assistant.collaboration-scope.ts';
import type { Conversation } from './assistant.repo.ts';
import type { AssistantService } from './assistant.service.ts';

type Deps = {
  gitReviews: Pick<GitReviewsService, 'get'>;
  conversations: Pick<AssistantService, 'development'>;
};

export function reviewScope(deps: Deps, c: Conversation) {
  if (!c.workspaceId || !c.projectId) throw denied();
  const direct = deps.conversations.development.info(c.workspaceId).kind === DevelopmentWorkspaceKind.Direct;
  return (item: GitReviewDTO) =>
    item.projectId === c.projectId &&
    (item.to !== null ||
      item.workspaceId === c.workspaceId ||
      (direct && (!item.workspaceId || item.workspaceKind === DevelopmentWorkspaceKind.Direct)));
}

/** 审查 ID 沿原对象取来源。委派只能访问获准项目的版本报告与所选检出的现场报告。 */
export function scopeReview(
  deps: Deps,
  c: Conversation,
  impl: OperationImpl,
  given: Record<string, unknown>,
): OperationImpl {
  const id = impl.contract.id;
  if (id !== getGitReviewOp.id && id !== stopGitReviewOp.id && id !== listGitReviewsOp.id) return impl;
  const inScope = reviewScope(deps, c);
  if (id === listGitReviewsOp.id)
    return {
      contract: impl.contract,
      async run(raw, execution) {
        const result = listGitReviewsOp.output.parse(await impl.run(raw, execution));
        return { ...result, items: result.items.filter(inScope) };
      },
    };
  const { reviewId } = getGitReviewOp.input.parse(given);
  if (!inScope(deps.gitReviews.get(reviewId))) throw denied();
  return impl;
}
