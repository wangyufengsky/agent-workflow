import { z } from 'zod';
import { GIT_REVIEW_FINDINGS_MAX } from '../../constants/limits.ts';
import { NodeKind, WorkflowKind } from '../../enums/workflow.ts';
import type { PlanGraph } from '../../workflow/plan-graph.ts';
import { codeFindingSchema, fullGitCommitShaSchema } from './git.ts';

export const CODE_REVIEW_WORKFLOW_KEY = 'code_review';
export const VERSION_REVIEW_WORKFLOW_KEY = 'version_review';
export const SECURITY_REVIEW_WORKFLOW_KEY = 'security_review';
export const DESIGN_PROPOSAL_WORKFLOW_KEY = 'design_proposal';
export const TASK_CODE_REVIEW_NODE_KEY = 'review';
export const isTaskCodeReview = (workflow: { key: string; kind: WorkflowKind }): boolean =>
  workflow.kind === WorkflowKind.Builtin &&
  [CODE_REVIEW_WORKFLOW_KEY, VERSION_REVIEW_WORKFLOW_KEY, SECURITY_REVIEW_WORKFLOW_KEY].includes(workflow.key);

export const isCodeReviewStep = (node: { key: string; kind?: NodeKind | undefined }) =>
  node.key === TASK_CODE_REVIEW_NODE_KEY || node.kind === NodeKind.Revise;

/** 调整计划可以增减辅助步骤、修改重点。交付读取最后一轮审查，须保留原审及历次返工的身份和次序。 */
export function keepsReviewSteps(base: PlanGraph, edited: PlanGraph) {
  const required = base.nodes.filter(isCodeReviewStep);
  const next = edited.nodes.filter(isCodeReviewStep);
  return (
    required.length === next.length &&
    required.every(
      (step, i) => step.key === next[i]?.key && (step.kind ?? NodeKind.Normal) === (next[i]?.kind ?? NodeKind.Normal),
    )
  );
}

export const isDesignProposalWorkflow = (workflow: { key: string; kind: WorkflowKind }) =>
  workflow.kind === WorkflowKind.Builtin && workflow.key === DESIGN_PROPOSAL_WORKFLOW_KEY;

export const taskCodeReviewScopeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('diff'), from: fullGitCommitShaSchema, to: fullGitCommitShaSchema }),
  z.object({ kind: z.literal('files'), commit: fullGitCommitShaSchema, directory: z.string() }),
]);

export const taskCodeReviewInputSchema = z.object({
  scope: taskCodeReviewScopeSchema,
  findings: z.array(codeFindingSchema).max(GIT_REVIEW_FINDINGS_MAX),
});
export type TaskCodeReviewInput = z.infer<typeof taskCodeReviewInputSchema>;

export const taskCodeReviewReportSchema = z.object({
  scope: taskCodeReviewScopeSchema,
  findings: z.array(
    codeFindingSchema.extend({
      location: z.object({ commit: fullGitCommitShaSchema, path: z.string() }),
    }),
  ),
});
export type TaskCodeReviewReport = z.infer<typeof taskCodeReviewReportSchema>;
