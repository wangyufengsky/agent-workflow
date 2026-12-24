import {
  AppError,
  DevelopmentWorkspaceKind,
  ErrorCode,
  GitCheckoutKind,
  gitCheckoutSchema,
  gitMergeOp,
  gitMergeWithAiOp,
  type OperationContract,
  OperationRisk,
} from '@aw/shared';
import type { DbExecutor } from '../../core/db/database.ts';
import { mergeSource } from '../git/index.ts';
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
  if (delegated && (c.projectId !== id || (contract.risk !== OperationRisk.Read && !contract.input.shape.checkout)))
    throw denied();
  const input = { ...given, [key]: id };
  // 显式分支保留名字供任务归属检查。HEAD、相对版本和工作树局部引用在来源处固定，合并时不能在目标树重新解释。
  if (
    (contract.id === gitMergeOp.id || contract.id === gitMergeWithAiOp.id) &&
    typeof given.source === 'string' &&
    given.source
  ) {
    const src = await development.resolveCheckout(id, id === c.projectId ? (c.workspaceId ?? undefined) : undefined);
    const { branch, sha } = await mergeSource(src.directory, given.source);
    return { ...input, source: branch ?? sha };
  }
  if (!contract.input.shape.checkout) return input;
  const selected = given.checkout === undefined ? undefined : gitCheckoutSchema.parse(given.checkout);
  const own = c.projectId === id ? c.workspaceId : null;
  if (delegated && selected && (selected.kind !== GitCheckoutKind.Workspace || selected.workspaceId !== own))
    throw denied();
  if (selected) return input;
  if (own) return { ...input, checkout: { kind: GitCheckoutKind.Workspace, workspaceId: own } };
  const options = (await development.choices(id)).filter((w) => w.kind === DevelopmentWorkspaceKind.Isolated);
  if (options.length)
    throw new AppError(
      ErrorCode.ValidationFailed,
      'Several working trees are available. Use worktrees_list and specify checkout.',
      {
        issues: [{ path: ['checkout'], message: 'Select the main checkout or an active workspace ID' }],
        workspaces: options.map(({ workspaceId, branch, busy }) => ({ workspaceId, branch, busy })),
      },
    );
  return { ...input, checkout: { kind: GitCheckoutKind.Main } };
}
