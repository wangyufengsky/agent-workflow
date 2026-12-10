import { z } from 'zod';
import { PREVIEW_PAGES_MAX } from '../constants/limits.ts';
import { diffScopePathsSchema } from '../contracts/api/performance.ts';
import { viewportPresetSchema } from '../enums/browser.ts';
import { AcceptanceCheckKind } from '../enums/task.ts';
import { nodeKindSchema, requiredStepPositionSchema } from '../enums/workflow.ts';

export const NODE_KEY_PATTERN = /^[a-z0-9_]{1,40}$/;

const pagePathSchema = z.string().startsWith('/');
export const pageCheckPagesSchema = z.array(pagePathSchema).min(1).max(PREVIEW_PAGES_MAX);
const pageCheckViewportsSchema = z.array(viewportPresetSchema).min(1);
/** `requirementItemId`: the checklist item a verify step's command check decides (31 §2.2). */
const requirementItemId = z.string().optional();

const diffScopeCheck = z.object({ kind: z.literal(AcceptanceCheckKind.DiffScope), paths: diffScopePathsSchema });

export const acceptanceCheckSchema = z.discriminatedUnion('kind', [
  diffScopeCheck,
  z.object({ kind: z.literal(AcceptanceCheckKind.Command), command: z.string().min(1), requirementItemId }),
  /** Without pages, the project's key pages; without viewports, PAGE_CHECK_VIEWPORTS (29 §7.1). */
  z.object({
    kind: z.literal(AcceptanceCheckKind.Browser),
    pages: pageCheckPagesSchema.optional(),
    viewports: pageCheckViewportsSchema.optional(),
  }),
  z.object({ kind: z.literal(AcceptanceCheckKind.AiReview), focus: z.string().min(1).optional() }),
]);
export type AcceptanceCheck = z.infer<typeof acceptanceCheckSchema>;

export const acceptanceSchema = z.object({
  checks: z.array(acceptanceCheckSchema),
  manual: z.boolean(),
});
export type Acceptance = z.infer<typeof acceptanceSchema>;

/**
 * A node's acceptance as it runs (10 §nodes `acceptance`): the plan's, resolved (13 §1); a page check's pages and
 * viewports are frozen then. A command or page check the user skipped after it could not run stays, marked
 * `skipped` (D116); plans never carry the mark.
 */
export const nodeAcceptanceSchema = z.object({
  checks: z.array(
    z.discriminatedUnion('kind', [
      diffScopeCheck,
      z.object({
        kind: z.literal(AcceptanceCheckKind.Command),
        command: z.string().min(1),
        autoProject: z.literal(true).optional(),
        skipped: z.literal(true).optional(),
        requirementItemId,
      }),
      z.object({
        kind: z.literal(AcceptanceCheckKind.Browser),
        pages: pageCheckPagesSchema,
        viewports: pageCheckViewportsSchema,
        skipped: z.literal(true).optional(),
      }),
      z.object({ kind: z.literal(AcceptanceCheckKind.AiReview), focus: z.string().min(1).optional() }),
    ]),
  ),
  manual: z.boolean(),
});
export type NodeAcceptance = z.infer<typeof nodeAcceptanceSchema>;

// Size limits (node count, instruction length) are plan problems reported by validatePlanGraph, not schema errors,
// so the model receives PLAN_INVALID with a hint instead of a generic validation failure.
export const planNodeSpecSchema = z.object({
  key: z.string().regex(NODE_KEY_PATTERN),
  title: z.string().min(1),
  roleKey: z.string().min(1),
  instructions: z.string().min(1),
  dependsOn: z.array(z.string()),
  acceptance: acceptanceSchema.optional(),
  kind: nodeKindSchema.optional(),
});
export type PlanNodeSpec = z.infer<typeof planNodeSpecSchema>;

export const planGraphSchema = z.object({ nodes: z.array(planNodeSpecSchema) });
export type PlanGraph = z.infer<typeof planGraphSchema>;

export const requiredStepSchema = planNodeSpecSchema.extend({ position: requiredStepPositionSchema.optional() });
export type RequiredStep = z.infer<typeof requiredStepSchema>;

export const workflowCheckpointsSchema = z.object({ confirm_plan: z.boolean(), accept_each_node: z.boolean() });

/** `workflows.definition` (10 §workflows). */
export const workflowDefinitionSchema = z.object({
  allowedRoles: z.array(z.string().min(1)),
  plannerRole: z.string().min(1).optional(),
  plannerGuidance: z.string().optional(),
  requiredSteps: z.array(requiredStepSchema).optional(),
  template: planGraphSchema.optional(),
  checkpoints: workflowCheckpointsSchema,
  defaultAcceptance: acceptanceSchema,
});
export type WorkflowDefinition = z.infer<typeof workflowDefinitionSchema>;
