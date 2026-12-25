import { createHash } from 'node:crypto';
import {
  AppError,
  type AssistantWorkspaceDTO,
  type DelegationSource,
  ErrorCode,
  DevelopmentWorkspaceKind as Kind,
  DevelopmentRole as Role,
} from '@aw/shared';
import { assertWritableCheckout, type ResolvedCheckout } from '../git/index.ts';
import type { assistantDelegationsTable } from './assistant.collaboration.table.ts';

export function sourceChanged() {
  return new AppError(
    ErrorCode.AssistantWorkspaceUnavailable,
    'The delegation source changed or is no longer available.',
  );
}

export function delegationLocation(
  projectId: string,
  workspaceId: string | null,
  { directory, identity, head, branch, isolated }: ResolvedCheckout,
): DelegationSource {
  const revision = createHash('sha256')
    .update(JSON.stringify([projectId, workspaceId, directory, identity, branch]))
    .digest('hex');
  return { projectId, workspaceId, directory, head, branch, kind: isolated ? Kind.Isolated : Kind.Direct, revision };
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

/** 出队和追问续跑都复核登记现场。共享目录允许前一位在同一分支提交，独立树允许从原基准继续提交。 */
export function assertDelegatedCheckout(
  job: typeof assistantDelegationsTable.$inferSelect | undefined,
  workspace: AssistantWorkspaceDTO,
  current: ResolvedCheckout,
) {
  if (job?.finishedAt !== null) return;
  if (job.role === Role.Build) assertWritableCheckout(current, false);
  if (!job.checkout) return;
  const { source, workspaceId, isolated } = job.checkout;
  if (workspaceId !== workspace.id || source.projectId !== workspace.projectId || job.directory !== current.directory)
    throw sourceChanged();
  if (isolated) {
    if (!current.isolated || workspace.baseSha !== source.head) throw sourceChanged();
    return;
  }
  assertSource(source, delegationLocation(workspace.projectId, source.workspaceId, current), false);
}
