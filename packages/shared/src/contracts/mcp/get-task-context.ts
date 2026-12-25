import { z } from 'zod';
import { requirementVerificationKindSchema } from '../../enums/requirement.ts';
import { dbTypeSchema } from '../../enums/system.ts';
import { attemptKindSchema, nodeStatusSchema } from '../../enums/task.ts';
import { workflowDeliverableSchema } from '../../enums/workflow.ts';
import { nodeAcceptanceSchema, planNodeSpecSchema } from '../../workflow/plan-graph.ts';
import { browserTestScopeSchema } from '../api/browser-cases.ts';
import { replayEvidenceSchema } from '../api/comparison-replay.ts';
import { comparisonInputSchema } from '../api/system-comparison.ts';
import { functionalTestScopeSchema } from '../api/tasks.ts';
import { McpToolName } from './names.ts';
import { nodeHandoffOutputSchema } from './node-handoff.ts';
import { submissionGuideOutputSchema } from './submission-guide.ts';

export const getTaskContextInputSchema = z.object({});

/** `get_task_context` (12 §6.1): everything an attempt needs to know about its task. */
export const getTaskContextOutputSchema = z.object({
  task: z.object({
    key: z.string(),
    title: z.string(),
    requirement: z.string(),
    browserTest: browserTestScopeSchema.optional(),
    functionalTest: functionalTestScopeSchema.optional(),
    workflow: z.string(),
    deliverable: workflowDeliverableSchema,
  }),
  functionalTest: z
    .object({
      phase: z.string(),
      tools: z.array(z.enum(McpToolName)),
      runId: z.string().nullable(),
      environmentReady: z.boolean(),
      pendingCaseIds: z.array(z.string()),
      lastEvent: z.number().int().nonnegative(),
    })
    .optional(),
  project: z.object({
    name: z.string(),
    defaultBranch: z.string(),
    /** The key pages of the project's page preview; null when it has none (29 §4). */
    previewPages: z.array(z.string()).nullable(),
  }),
  workspace: z.object({ path: z.string(), branch: z.string(), baseCommit: z.string() }),
  comparisonInput: comparisonInputSchema.optional(),
  replayEvidence: replayEvidenceSchema.optional(),
  comparisonStaticCommit: z.string().optional(),
  oldWorkspace: z.object({ path: z.string(), baseCommit: z.string() }).optional(),
  attempt: z.object({ kind: attemptKindSchema, seq: z.number(), retryFeedback: z.string().optional() }),
  submission: submissionGuideOutputSchema.pick({ tool: true, allowed: true }).optional(),
  askOnUncertainty: z.boolean(),
  plan: z
    .object({
      version: z.number(),
      summary: z.string().optional(),
      nodes: z.array(
        z.object({
          key: z.string(),
          title: z.string(),
          role: z.string(),
          status: nodeStatusSchema,
          dependsOn: z.array(z.string()),
          resultSummary: z.string().optional(),
        }),
      ),
    })
    .optional(),
  node: z
    .object({
      key: z.string(),
      title: z.string(),
      role: z.string(),
      instructions: z.string(),
      acceptance: nodeAcceptanceSchema,
      dependsOn: z.array(z.string()),
    })
    .optional(),
  upstream: z.array(
    z.object({
      key: z.string(),
      title: z.string(),
      summary: z.string(),
      changedFiles: z.array(z.string()),
      handoff: nodeHandoffOutputSchema.optional(),
      handoffAvailable: z.literal(true).optional().describe('Fetch this handoff with get_node_output if relevant'),
    }),
  ),
  answeredQuestions: z.array(z.object({ question: z.string(), answer: z.string() })),
  userFeedback: z.array(z.string()),
  planning: z
    .object({
      guidance: z.string().optional(),
      allowedRoles: z.array(z.object({ key: z.string(), name: z.string(), description: z.string() })),
      requiredSteps: z.array(planNodeSpecSchema),
      maxNodes: z.number(),
    })
    .optional(),
  databases: z.array(z.object({ name: z.string(), type: dbTypeSchema })),
  /** The task's acceptance checklist (31 §2.2), current version; empty without one. */
  requirements: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      expected: z.string(),
      required: z.boolean(),
      verification: requirementVerificationKindSchema,
    }),
  ),
});
export type TaskContext = z.infer<typeof getTaskContextOutputSchema>;
