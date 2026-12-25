import {
  AppError,
  type AssistantWorkspaceDTO,
  type DevelopmentDelivery,
  ErrorCode,
  GitMergeStrategy,
  gitMergeOp,
  gitMergeResultSchema,
  gitPushOp,
  type SendAssistantMessageRequest,
} from '@aw/shared';
import { assertWritableCheckout, branchExists, type ResolvedCheckout, resolveCommit } from '../git/index.ts';
import { type CheckoutApproval, gitDestination } from './assistant.checkout-approval.ts';

/** 交付范围只用于本轮，不混入草稿、转任务需求或下一轮的授权。 */
export function deliveryInstruction(delivery: DevelopmentDelivery) {
  const steps = ['Verify the requested changes. Preserve unrelated working tree and staged changes.'];
  if (delivery.mode === 'local')
    return [
      ...steps,
      'Leave changes uncommitted. Do not merge or push.',
      'The app already checked Git status and tracks the diff. For simple text edits use native read, edit, then read to verify. Do not run shell or Git for these. Use shell only when the change requires it, such as running code tests.',
    ].join(' ');
  steps.push('Commit only the requested changes on the working branch using Git in this workspace.');
  if ('target' in delivery)
    steps.push(
      `Merge the working branch into local target ${JSON.stringify(delivery.target)}. Use app_call for git_merge with the working branch name as source and merge strategy. Stop and report conflicts without overwriting local work.`,
    );
  if (delivery.mode === 'push' || delivery.mode === 'mergePush')
    steps.push(
      `Push only the ${delivery.mode === 'push' ? 'working' : 'merged target'} branch to origin under its own name. Use app_call for git_push. Never force push.`,
    );
  steps.push(
    'Report the commit and actual results. Stop on verification or Git failure. Only perform the selected steps.',
  );
  return steps.join(' ');
}

/** 排队前核准用户看到的来源，锁定合并目标与远端。执行本轮修改前再查来源。 */
export async function prepareDelivery(
  scope: DevelopmentDelivery,
  workspace: AssistantWorkspaceDTO,
  source: ResolvedCheckout,
  repository: string,
  selected: SendAssistantMessageRequest['deliverySource'],
) {
  const changed = () => new AppError(ErrorCode.AssistantWorkspaceUnavailable, 'The selected delivery checkout changed');
  assertWritableCheckout(source, false);
  if (
    selected &&
    (selected.workspaceId !== workspace.id || selected.branch !== source.branch || selected.commit !== source.head)
  )
    throw changed();
  // 旧调用未说明用户看见的实际分支。离开创建分支时沿用原行为，合并或推送另行确认。
  const grant =
    selected || source.branch === workspace.branch
      ? await deliveryApproval(scope, workspace.projectId, repository, source)
      : undefined;
  return (workspaceId: string | null, current: ResolvedCheckout | undefined) => {
    if (
      workspaceId !== workspace.id ||
      !current ||
      current.identity !== source.identity ||
      current.directory !== source.directory ||
      current.branch !== source.branch ||
      current.head !== source.head
    )
      throw changed();
    return grant;
  };
}

/** 源分支允许本轮按要求新增提交，实际推送仍核对本轮结果。 */
export async function deliveryApproval(
  scope: DevelopmentDelivery,
  projectId: string,
  repoPath: string,
  source: ResolvedCheckout,
) {
  const { branch, identity } = source;
  if (!branch || scope.mode === 'local' || scope.mode === 'commit') return;
  let merge = 'target' in scope ? scope.target : undefined;
  let push = scope.mode === 'push' ? branch : undefined;
  const start =
    merge && (await branchExists(repoPath, merge)) ? await resolveCommit(repoPath, 'refs/heads/' + merge) : undefined;
  const destination =
    scope.mode === 'push' || scope.mode === 'mergePush' ? await gitDestination(repoPath, true) : undefined;
  let merged: string | undefined;
  return (op: string, input: Record<string, unknown>, proof?: CheckoutApproval) => {
    if (input.id !== projectId || !proof) return;
    const matches = proof.identity === identity && proof.target.branch === branch;
    const stale = () =>
      new AppError(
        ErrorCode.AssistantWorkspaceUnavailable,
        'The delivery source or destination changed. Confirm a new delivery.',
      );
    if (
      op === gitMergeOp.id &&
      merge &&
      input.source === branch &&
      input.target === merge &&
      input.strategy === GitMergeStrategy.Merge
    ) {
      merge = undefined;
      if (
        !matches ||
        !start ||
        proof.target.refs?.[0]?.sha !== proof.target.head ||
        proof.target.refs?.[1]?.sha !== start
      )
        throw stale();
      return (output: unknown) => {
        const outcome = gitMergeResultSchema.parse(output);
        if (scope.mode === 'mergePush' && outcome.merged) {
          push = scope.target;
          merged = outcome.commit;
        }
      };
    }
    if (op === gitPushOp.id && push && input.branch === push) {
      push = undefined;
      if (
        !matches ||
        !destination ||
        proof.destination !== destination ||
        proof.target.refs?.[0]?.sha !== (merged ?? proof.target.head)
      )
        throw stale();
      return () => undefined;
    }
  };
}
