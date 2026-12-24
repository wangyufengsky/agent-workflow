import { AppError, ErrorCode, GitCheckoutKind, type GitCheckoutTarget } from '@aw/shared';
import type { OperationExecution } from '../../core/operations/operations.ts';
import { assertWritableCheckout } from '../git/index.ts';
import type { RepositoryServiceDeps } from './repository.service.ts';

/** 同一仓库串行修改 refs。锁内只做即时占用，不等其他会话或模型释放目录。 */
export function checkoutMutation({ projects, resolveCheckout, locks, acquireWrite }: RepositoryServiceDeps) {
  return async <T>(
    { id, checkout }: GitCheckoutTarget,
    execution: OperationExecution | undefined,
    changesBranch: boolean,
    write: (directory: string) => Promise<T>,
  ) => {
    const repo = projects.getRepository(id).repoPath;
    return locks.run(repo, async () => {
      const target = await resolveCheckout(
        id,
        checkout?.kind === GitCheckoutKind.Workspace ? checkout.workspaceId : undefined,
      );
      if (projects.getRepository(id).repoPath !== repo)
        throw new AppError(ErrorCode.AssistantWorkspaceUnavailable, 'The project location changed', { id });
      assertWritableCheckout(target, changesBranch);
      const release = acquireWrite(target.directory, execution?.ownerId);
      try {
        await execution?.revalidate();
        return await write(target.directory);
      } finally {
        release();
      }
    });
  };
}
