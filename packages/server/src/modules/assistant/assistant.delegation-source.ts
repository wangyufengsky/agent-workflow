import { createHash } from 'node:crypto';
import {
  AppError,
  type DelegationSource,
  type DevelopmentAgentDTO,
  type delegationCallSchema,
  ErrorCode,
  DevelopmentWorkspaceKind as Kind,
  type PermissionMode,
  DevelopmentRole as Role,
} from '@aw/shared';
import type { z } from 'zod';
import type { DbExecutor } from '../../core/db/database.ts';
import { assertWritableCheckout } from '../git/index.ts';
import { assertDelegationScope, denied } from './assistant.collaboration-scope.ts';
import { projectConfigSources } from './assistant.project-config.ts';
import type { AssistantService } from './assistant.service.ts';

export function sourceChanged() {
  return new AppError(
    ErrorCode.AssistantWorkspaceUnavailable,
    'The delegation source changed or is no longer available.',
  );
}

/** 只接收服务端确定的项目、父会话。身份用于检验同路径替换，不能由工具参数声明。 */
export async function delegationSource(
  assistant: AssistantService,
  parentId: string,
  requestedProjectId?: string,
  write = true,
): Promise<DelegationSource> {
  const parent = assistant.get(parentId);
  const projectId = requestedProjectId ?? parent.workspace?.projectId;
  if (!projectId) throw denied();
  const workspaceId = parent.projectId === projectId ? parent.workspace?.id : undefined;
  const checkout = await assistant.development.resolveCheckout(projectId, workspaceId);
  if (write) assertWritableCheckout(checkout, false);
  const { directory, identity, head, branch, isolated } = checkout;
  if (!workspaceId && !assistant.development.trusted(projectId) && projectConfigSources(directory).length)
    throw sourceChanged();
  const revision = createHash('sha256')
    .update(JSON.stringify([projectId, workspaceId, directory, identity, branch]))
    .digest('hex');
  return {
    projectId,
    workspaceId: workspaceId ?? null,
    directory,
    head,
    branch,
    kind: isolated ? Kind.Isolated : Kind.Direct,
    revision,
  };
}

export function assertSource(expected: DelegationSource, current: DelegationSource, creating: boolean) {
  if (
    expected.revision !== current.revision ||
    expected.directory !== current.directory ||
    expected.projectId !== current.projectId ||
    expected.workspaceId !== current.workspaceId ||
    expected.kind !== current.kind ||
    expected.branch !== current.branch ||
    ((creating || expected.branch === null) && expected.head !== current.head)
  )
    throw sourceChanged();
}

// 准备工作树会等待仓库锁，Git 钩子也可能长时间运行。启动会话前重验委派路径。
export async function prepareDelegation(
  db: DbExecutor,
  assistant: AssistantService,
  input: z.output<typeof delegationCallSchema>,
  agent: DevelopmentAgentDTO,
  mode: PermissionMode,
) {
  const { id, isolated, agentId, targetProjectId } = input;
  const resolve = () => delegationSource(assistant, id, targetProjectId, agent.role === Role.Build);
  const source = input.delegationSource ?? (await resolve());
  const { projectId, workspaceId } = source;
  function checkAccess() {
    const parent = assistant.get(id);
    if (
      assistant.permissionMode(id) !== mode ||
      assistant.development.agents.find(agentId, projectId).role !== agent.role
    )
      throw denied();
    if (agent.role !== Role.Build) return;
    if (
      !input.allowWrite ||
      (parent.agent && parent.agent.role !== Role.Build) ||
      (targetProjectId && (targetProjectId !== parent.projectId) !== Boolean(input.crossProject))
    )
      throw denied();
    assertDelegationScope(db, id, Role.Build, mode);
  }
  async function verify() {
    assertSource(source, await resolve(), true);
    checkAccess();
  }
  checkAccess();
  if (isolated && !source.head)
    throw new AppError(ErrorCode.GitBaseBranchNotFound, 'An isolated delegation needs a source commit');
  if (!isolated && workspaceId) {
    if (input.delegationSource) await verify();
    return { source, workspace: assistant.development.active(workspaceId, projectId) };
  }
  const workspace = await assistant.development.createWorkspace(
    {
      projectId,
      kind: isolated ? Kind.Isolated : Kind.Direct,
      ...(isolated && source.head ? { ref: source.head } : {}),
    },
    verify,
  );
  try {
    if (isolated) {
      const child = await assistant.development.resolveCheckout(projectId, workspace.id);
      assertWritableCheckout(child, false);
      if (child.head !== source.head) throw sourceChanged();
      await verify();
    } else checkAccess();
    return { source, workspace };
  } catch (error) {
    if (isolated) await assistant.development.release(workspace.id);
    throw error;
  }
}
