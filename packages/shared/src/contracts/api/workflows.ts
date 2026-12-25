import { z } from 'zod';
import { modelEffortSchema } from '../../constants/settings.ts';
import {
  roleBaseAgentSchema,
  roleKindSchema,
  workflowDeliverableSchema,
  workflowKindSchema,
  workflowPlanningSchema,
} from '../../enums/workflow.ts';
import { workflowProblemSchema } from '../../errors/workflow-problems.ts';
import { workflowDefinitionSchema } from '../../workflow/plan-graph.ts';

/** Keys of custom workflows and roles: stable identifiers that plans and definitions refer to. */
export const DEFINITION_KEY_PATTERN = /^[a-z][a-z0-9_]{0,39}$/;
const definitionKeySchema = z.string().regex(DEFINITION_KEY_PATTERN);

/** Requires either `copyFrom` or every field of a new definition (a REST body cannot be a union of objects here). */
const requireNewOrCopy =
  <K extends string>(fields: readonly K[]) =>
  (value: Partial<Record<K | 'copyFrom', unknown>>, ctx: z.RefinementCtx) => {
    if (value.copyFrom !== undefined) return;
    for (const field of fields) {
      if (value[field] === undefined) {
        ctx.addIssue({ code: 'custom', path: [field], message: 'required unless copyFrom is given' });
      }
    }
  };

/** `roles` row (10 §roles): who an attempt works as. */
export const roleSchema = z.object({
  id: z.string(),
  key: z.string(),
  name: z.string(),
  kind: roleKindSchema,
  baseAgent: roleBaseAgentSchema,
  description: z.string(),
  /** Appended to the agent prompt of every session working as this role (12 §2). */
  prompt: z.string(),
  /** `provider/model`; null falls back to the `ai.defaultModel` setting, then opencode's default. */
  model: z.string().nullable(),
  effort: modelEffortSchema.nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type RoleDTO = z.infer<typeof roleSchema>;

export const updateRoleRequestSchema = z.object({
  id: z.string(),
  name: z.string().trim().min(1).optional(),
  description: z.string().optional(),
  prompt: z.string().min(1).optional(),
  model: z.string().min(1).nullable().optional(),
  effort: modelEffortSchema.nullable().optional(),
});
export type UpdateRoleRequest = z.infer<typeof updateRoleRequestSchema>;

/** `POST /roles` (11 §4): a new custom role, or a copy of `copyFrom` under a new key and name. */
export const createRoleRequestSchema = z
  .object({
    key: definitionKeySchema,
    name: z.string().trim().min(1),
    copyFrom: z.string().optional(),
    description: z.string().optional(),
    baseAgent: roleBaseAgentSchema.optional(),
    prompt: z.string().min(1).optional(),
    model: z.string().min(1).nullable().optional(),
    effort: modelEffortSchema.nullable().optional(),
  })
  .superRefine(requireNewOrCopy(['baseAgent', 'prompt']));
export type CreateRoleRequest = z.infer<typeof createRoleRequestSchema>;

/** One version of a workflow (rows are immutable; editing adds a version). */
export const workflowSummarySchema = z.object({
  id: z.string(),
  key: z.string(),
  version: z.number(),
  kind: workflowKindSchema,
  name: z.string(),
  description: z.string(),
  planning: workflowPlanningSchema,
  deliverable: workflowDeliverableSchema,
  createdAt: z.number(),
});
export type WorkflowSummaryDTO = z.infer<typeof workflowSummarySchema>;

export const workflowSchema = workflowSummarySchema.extend({ definition: workflowDefinitionSchema });
export type WorkflowDTO = z.infer<typeof workflowSchema>;

const editableDefinition = workflowDefinitionSchema.omit({ reviewScope: true });

export const updateWorkflowRequestSchema = z.object({
  id: z.string(),
  name: z.string().trim().min(1).optional(),
  description: z.string().optional(),
  definition: editableDefinition.optional(),
});
export type UpdateWorkflowRequest = z.infer<typeof updateWorkflowRequestSchema>;

/** `POST /workflows` (11 §4): a new custom workflow, or a copy of the version `copyFrom` under a new key and name. */
export const createWorkflowRequestSchema = z
  .object({
    key: definitionKeySchema,
    name: z.string().trim().min(1),
    copyFrom: z.string().optional(),
    description: z.string().optional(),
    planning: workflowPlanningSchema.optional(),
    deliverable: workflowDeliverableSchema.optional(),
    definition: editableDefinition.optional(),
  })
  .superRefine(requireNewOrCopy(['planning', 'deliverable', 'definition']));
export type CreateWorkflowRequest = z.infer<typeof createWorkflowRequestSchema>;

/** `POST /workflows/validate`: the editor's check before saving. */
export const validateWorkflowRequestSchema = z.object({
  planning: workflowPlanningSchema,
  definition: editableDefinition,
});
export const validateWorkflowResponseSchema = z.object({ problems: z.array(workflowProblemSchema) });
export type ValidateWorkflowResponse = z.infer<typeof validateWorkflowResponseSchema>;
