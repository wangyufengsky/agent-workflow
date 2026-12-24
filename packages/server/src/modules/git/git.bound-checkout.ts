import { AppError, type CodeLocation, ErrorCode, type PermissionMode } from '@aw/shared';
import type { OperationExecution } from '../../core/operations/operations.ts';
import { checkoutIdentity, type ResolveCheckout } from './git.checkout.ts';

export type BoundCheckoutDeps = {
  resolveCheckout: ResolveCheckout;
  workspaceDirectory(projectId: string, workspaceId: string): string;
};

export type BoundCheckout = {
  directory: string;
  /** 写入尝试或读取旧会话前，同步检查登记、真实目录与受信状态。 */
  assertDirectory(previousDirectory?: string): void;
  /** 出队或完成扫描时核对本次请求选定的分支，允许期间编辑文件或在同一分支提交。 */
  revalidate(onChecked?: (current: CodeLocation) => void): Promise<void>;
};

/** 工作区对象只认原登记。项目代码可显式使用主目录，冻结资料和无项目文稿保留自己的目录。 */
export async function boundCheckout(
  { resolveCheckout, workspaceDirectory }: BoundCheckoutDeps,
  { projectId, workspaceId }: { projectId: string | null; workspaceId?: string | null | undefined },
  scope: 'workspace' | 'project' = 'workspace',
): Promise<BoundCheckout | undefined> {
  if (workspaceId == null && (scope === 'workspace' || projectId === null)) return undefined;
  const unavailable = () =>
    new AppError(ErrorCode.AssistantWorkspaceUnavailable, 'The source checkout changed', { workspaceId });
  if (projectId === null) throw unavailable();
  const expected = await resolveCheckout(projectId, workspaceId ?? undefined);
  const { directory } = expected;
  const assertDirectory = (previousDirectory?: string) => {
    if (
      checkoutIdentity(directory) !== expected.identity ||
      (workspaceId != null && workspaceDirectory(projectId, workspaceId) !== directory) ||
      (previousDirectory !== undefined && previousDirectory !== directory)
    )
      throw unavailable();
  };
  assertDirectory();
  return {
    directory,
    assertDirectory,
    async revalidate(onChecked) {
      const current = await resolveCheckout(projectId, workspaceId ?? undefined);
      if (
        current.identity !== expected.identity ||
        current.branch !== expected.branch ||
        (current.branch === null && current.head !== expected.head)
      )
        throw unavailable();
      assertDirectory(current.directory);
      onChecked?.({ branch: current.branch, head: current.head });
    },
  };
}

/** 业务对象已创建时，领取模型槽位仍需检查原始授权；一个已结束的用户回合不会取消独立专员。 */
export function specialistLaunch(
  checkout: BoundCheckout | undefined,
  execution: OperationExecution | undefined,
  onChecked: (current: CodeLocation) => void,
  requiredMode?: () => PermissionMode,
) {
  if (!checkout && !execution) return {};
  return {
    async beforeLaunch() {
      await checkout?.revalidate(onChecked);
      // 权限来自独立业务对象，排队或恢复期间可能与当前发起人不再匹配。
      await execution?.revalidate('launch', requiredMode?.());
    },
  };
}
