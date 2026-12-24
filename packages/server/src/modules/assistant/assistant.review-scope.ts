import {
  DevelopmentWorkspaceKind,
  type GitReviewDTO,
  getGitReviewOp,
  listGitReviewsOp,
  stopGitReviewOp,
} from '@aw/shared';
import type { DbExecutor } from '../../core/db/database.ts';
import type { OperationImpl } from '../../core/operations/operations.ts';
import type { GitReviewsService } from '../git-reviews/index.ts';
import { denied, jobFor } from './assistant.collaboration-scope.ts';
import type { Conversation } from './assistant.repo.ts';
import type { AssistantService } from './assistant.service.ts';

type Deps = {
  db: DbExecutor;
  gitReviews: Pick<GitReviewsService, 'get'>;
  conversations: Pick<AssistantService, 'development'>;
};

/** 审查 ID 沿原对象取来源。普通会话可读历史，委派只能访问获准项目的版本报告与所选检出的现场报告。 */
export function scopeReview(
  deps: Deps,
  c: Conversation,
  impl: OperationImpl,
  given: Record<string, unknown>,
): OperationImpl {
  const id = impl.contract.id;
  if (id !== getGitReviewOp.id && id !== stopGitReviewOp.id && id !== listGitReviewsOp.id) return impl;
  if (!jobFor(deps.db, c.id)) return impl;
  if (!c.workspaceId || !c.projectId) throw denied();
  const direct = deps.conversations.development.info(c.workspaceId).kind === DevelopmentWorkspaceKind.Direct;
  const inScope = (item: GitReviewDTO) =>
    item.projectId === c.projectId &&
    (item.to !== null ||
      item.workspaceId === c.workspaceId ||
      (direct && (!item.workspaceId || item.workspaceKind === DevelopmentWorkspaceKind.Direct)));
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
