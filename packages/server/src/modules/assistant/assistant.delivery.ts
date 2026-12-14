import { type DevelopmentDelivery, GitMergeStrategy, gitMergeOp, gitMergeResultSchema, gitPushOp } from '@aw/shared';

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
      `Merge the working branch into local target ${JSON.stringify(delivery.target)}. Use agent-workflow-app_git_merge with the working branch name as source and merge strategy. Stop and report conflicts without overwriting local work.`,
    );
  if (delivery.mode === 'push' || delivery.mode === 'mergePush')
    steps.push(
      `Push only the ${delivery.mode === 'push' ? 'working' : 'merged target'} branch to origin under its own name. Use agent-workflow-app_git_push. Never force push.`,
    );
  steps.push(
    'Report the commit and actual results. Stop on verification or Git failure. Only perform the selected steps.',
  );
  return steps.join(' ');
}

/** 仅匹配用户选定的项目、分支和顺序。消费后或未匹配的操作仍走原审批流程。 */
export function deliveryApproval(scope: DevelopmentDelivery, projectId: string, branch: string | null) {
  let merge = 'target' in scope ? scope.target : undefined;
  let push = scope.mode === 'push' ? branch : undefined;
  return (op: string, input: Record<string, unknown>) => {
    if (!branch || input.id !== projectId) return;
    if (
      op === gitMergeOp.id &&
      merge &&
      input.source === branch &&
      input.target === merge &&
      input.strategy === GitMergeStrategy.Merge
    ) {
      merge = undefined;
      return (output: unknown) => {
        if (scope.mode === 'mergePush' && gitMergeResultSchema.parse(output).merged) push = scope.target;
      };
    }
    if (op === gitPushOp.id && push && input.branch === push) {
      push = undefined;
      return () => undefined;
    }
  };
}
