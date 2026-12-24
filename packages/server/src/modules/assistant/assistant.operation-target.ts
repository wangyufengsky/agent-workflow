import {
  AppError,
  DevelopmentWorkspaceKind,
  ErrorCode,
  GitCheckoutKind,
  GitReviewTarget,
  gitCheckoutSchema,
  gitMergeOp,
  gitMergeWithAiOp,
  gitReviewTargetInputSchema,
  listGitReviewsOp,
  type OperationContract,
  OperationRisk,
  startGitReviewOp,
} from '@aw/shared';
import type { DbExecutor } from '../../core/db/database.ts';
import { mergeSource, resolveCommit } from '../git/index.ts';
import { denied, jobFor } from './assistant.collaboration-scope.ts';
import type { Conversation } from './assistant.repo.ts';
import type { AssistantService } from './assistant.service.ts';

/** 先区分业务对象和工作树，再从服务端补齐允许缺省的参数。HTTP 按原契约直接走领域服务。 */
export async function operationTarget(
  db: DbExecutor,
  development: AssistantService['development'],
  c: Conversation,
  contract: OperationContract,
  given: Record<string, unknown>,
) {
  const key = contract.projectContext;
  if (!key) return given;
  const id = given[key] ?? c.projectId;
  if (typeof id !== 'string' || !id)
    throw new AppError(ErrorCode.ValidationFailed, 'Specify the AW project ID', {
      issues: [{ path: [key], message: 'AW project ID is required outside a project conversation' }],
    });
  const delegated = jobFor(db, c.id);
  const review = contract.id === startGitReviewOp.id ? gitReviewTargetInputSchema.parse(given.target) : undefined;
  if (
    delegated &&
    (c.projectId !== id || (contract.risk !== OperationRisk.Read && !contract.input.shape.checkout && !review))
  )
    throw denied();
  const input = { ...given, [key]: id };
  const own = c.projectId === id ? c.workspaceId : null;
  const source = () => development.resolveCheckout(id, own ?? undefined);
  if (contract.id === listGitReviewsOp.id && typeof given.to === 'string') {
    return { ...input, to: await resolveCommit((await source()).directory, given.to) };
  }
  if (review && review.kind !== GitReviewTarget.Worktree) {
    const { directory } = await source();
    const commit = (ref: string) => resolveCommit(directory, ref);
    if (review.kind === GitReviewTarget.Commit)
      return { ...input, target: { ...review, sha: await commit(review.sha) } };
    if (review.kind === GitReviewTarget.Branch) {
      const { branch, sha } = await mergeSource(directory, review.branch);
      return { ...input, target: { ...review, branch: branch ?? sha } };
    }
    const [from, to] = await Promise.all([commit(review.from), commit(review.to)]);
    return { ...input, target: { ...review, from, to } };
  }
  // 显式分支保留名字供任务归属检查。HEAD、相对版本和工作树局部引用在来源处固定，合并时不能在目标树重新解释。
  if (
    (contract.id === gitMergeOp.id || contract.id === gitMergeWithAiOp.id) &&
    typeof given.source === 'string' &&
    given.source
  ) {
    const src = await source();
    const { branch, sha } = await mergeSource(src.directory, given.source);
    return { ...input, source: branch ?? sha };
  }
  if (!review && !contract.input.shape.checkout) return input;
  const selected = review
    ? review.main
      ? { kind: GitCheckoutKind.Main }
      : review.workspaceId
        ? { kind: GitCheckoutKind.Workspace, workspaceId: review.workspaceId }
        : undefined
    : given.checkout === undefined
      ? undefined
      : gitCheckoutSchema.parse(given.checkout);
  if (delegated && selected && (selected.kind !== GitCheckoutKind.Workspace || selected.workspaceId !== own))
    throw denied();
  if (selected) return input;
  if (own)
    return review
      ? { ...input, target: { ...review, workspaceId: own } }
      : { ...input, checkout: { kind: GitCheckoutKind.Workspace, workspaceId: own } };
  const options = (await development.choices(id)).filter((w) => w.kind === DevelopmentWorkspaceKind.Isolated);
  if (options.length)
    throw new AppError(
      ErrorCode.ValidationFailed,
      review
        ? 'Several working trees are available. Use worktrees_list and specify target.workspaceId or target.main=true.'
        : 'Several working trees are available. Use worktrees_list and specify checkout.',
      {
        issues: [
          {
            path: review ? ['target', 'workspaceId'] : ['checkout'],
            message: 'Select the main checkout or an active workspace ID',
          },
        ],
        workspaces: options.map(({ workspaceId, branch, busy }) => ({ workspaceId, branch, busy })),
      },
    );
  return review
    ? { ...input, target: { ...review, main: true } }
    : { ...input, checkout: { kind: GitCheckoutKind.Main } };
}
