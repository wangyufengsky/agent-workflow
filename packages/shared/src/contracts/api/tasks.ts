import { z } from 'zod';
import {
  FUNCTIONAL_TEST_WRITES_MAX,
  LIST_PAGE_DEFAULT,
  LIST_PAGE_MAX,
  REQUIREMENT_MAX_CHARS,
  TASK_TITLE_MAX_CHARS,
} from '../../constants/limits.ts';
import {
  pageCheckErrorSchema,
  pageCheckUnrunnableSchema,
  pageCheckWarningSchema,
  viewportPresetSchema,
} from '../../enums/browser.ts';
import { DesignKnowledgeMatch } from '../../enums/design.ts';
import { worktreeStatusSchema } from '../../enums/git.ts';
import { permissionModeSchema } from '../../enums/system.ts';
import {
  AcceptanceCheckKind,
  acceptanceCheckKindSchema,
  checkUnrunnableReasonSchema,
  nodeStatusSchema,
  planSourceSchema,
  planStatusSchema,
  taskDisplayGroupSchema,
  taskEventEntitySchema,
  taskFailedPhaseSchema,
  taskStatusSchema,
} from '../../enums/task.ts';
import { nodeKindSchema, workflowDeliverableSchema, workflowPlanningSchema } from '../../enums/workflow.ts';
import { errorInfoSchema } from '../../errors/codes.ts';
import { nodeAcceptanceSchema, planGraphSchema } from '../../workflow/plan-graph.ts';
import { diffFileSchema } from '../mcp/get-task-diff.ts';
import { submitResultInputSchema } from '../mcp/submit-result.ts';
import { reviewIssueSchema } from '../mcp/submit-review.ts';
import { artifactTaskSchema } from './artifacts.ts';
import { attachmentIdsSchema, attachmentSchema } from './attachments.ts';
import { attemptSummarySchema } from './attempts.ts';
import {
  browserCaseHandoffSchema,
  browserCaseReportSchema,
  browserCaseSchema,
  browserTestScopeSchema,
} from './browser-cases.ts';
import { replayDispositionSchema, replayEvidenceSchema, replaySelectionSchema } from './comparison-replay.ts';
import { deliverySchema, taskPullRequestSchema } from './delivery.ts';
import { designImpactLookupSchema } from './designs.ts';
import { frontendRoundSchema } from './frontend.ts';
import {
  functionalTestCaseSchema,
  functionalTestLaunchSchema,
  functionalTestPrepareSchema,
  functionalTestServiceIdSchema,
  functionalTestServicePlanSchema,
} from './functional-testing.ts';
import { inboxItemSchema } from './inbox.ts';
import { performanceDiagnosisSchema, performanceOptimizationInputSchema, performanceRunSchema } from './performance.ts';
import { projectModuleCompoundSelectionSchema } from './project-modules.ts';
import { requirementItemsInputSchema } from './requirements.ts';
import { skillRefSchema } from './skills.ts';
import { comparisonReportSchema, replayBindingsSchema, transactionRowSchema } from './system-comparison.ts';
import { taskCodeReviewReportSchema } from './task-code-review.ts';

export const taskDesignImpactSchema = designImpactLookupSchema.extend({
  match: z.enum([DesignKnowledgeMatch.Exact, DesignKnowledgeMatch.Reference]),
  moduleCount: z.int().nonnegative(),
  transactionCount: z.int().nonnegative(),
  uncoveredPaths: z.array(z.string().min(1)),
});
export type TaskDesignImpactDTO = z.infer<typeof taskDesignImpactSchema>;

/** Resolved once when the task is created (11 §5.1) and never changed afterwards. */
export const checkpointsSchema = z.object({
  confirm_plan: z.boolean(),
  accept_each_node: z.boolean(),
  ask_on_uncertainty: z.boolean(),
});
export type Checkpoints = z.infer<typeof checkpointsSchema>;

export const SYSTEM_COMPARE_WORKFLOW_KEY = 'system_compare';
export const FUNCTIONAL_TEST_WORKFLOW_KEY = 'functional_test';
export const functionalTestScopeSchema = browserTestScopeSchema.extend({
  writes: z
    .array(browserTestScopeSchema.shape.writes.element.extend({ serviceId: functionalTestServiceIdSchema.optional() }))
    .max(FUNCTIONAL_TEST_WRITES_MAX),
  caseAttachmentIds: attachmentIdsSchema,
  compoundSelection: projectModuleCompoundSelectionSchema.optional(),
  compoundLaunch: z
    .object({
      baseline: z.string(),
      compoundName: z.string(),
      plan: functionalTestServicePlanSchema,
    })
    .optional(),
  moduleSelection: z
    .object({
      moduleId: z.string().min(1),
      configurationId: z.string().min(1).optional(),
      fingerprint: z.string().min(1).optional(),
    })
    .optional(),
  moduleLaunch: z
    .object({
      baseline: z.string(),
      moduleName: z.string(),
      configurationName: z.string(),
      launch: functionalTestLaunchSchema,
    })
    .optional(),
  onFailure: z.enum(['repair', 'repair_and_retest']).optional(),
});
export type FunctionalTestScope = z.infer<typeof functionalTestScopeSchema>;

export const performanceOptimizationSchema = performanceOptimizationInputSchema.extend({
  behavior: z.array(
    z.object({
      scope: functionalTestScopeSchema,
      definitions: z.array(functionalTestCaseSchema),
      prepare: functionalTestPrepareSchema,
    }),
  ),
  perfCommand: z.string(),
  checkCommand: z.string().nullable(),
});
export type PerformanceOptimization = z.infer<typeof performanceOptimizationSchema>;

export const createTaskRequestSchema = z.object({
  performanceOptimization: performanceOptimizationInputSchema.optional(),
  permissionMode: permissionModeSchema.optional(),
  projectId: z.string(),
  /** A specific workflow version. */
  workflowId: z.string(),
  browserTest: browserTestScopeSchema.optional(),
  functionalTest: functionalTestScopeSchema.omit({ moduleLaunch: true, compoundLaunch: true }).optional(),
  requirement: z.string().trim().min(1).max(REQUIREMENT_MAX_CHARS),
  /** Defaults to the requirement's first line. */
  title: z.string().trim().min(1).max(TASK_TITLE_MAX_CHARS).optional(),
  /** Defaults to the project's default branch. */
  baseBranch: z.string().min(1).optional(),
  comparison: z
    .object({
      oldProjectId: z.string().min(1),
      oldRef: z.string().trim().min(1).optional(),
      replay: z.array(replaySelectionSchema).min(1).optional(),
    })
    .optional(),
  checkpoints: checkpointsSchema.partial().optional(),
  /** Default true; false saves a draft. */
  start: z.boolean().optional(),
  /** Files attached to the requirement (30); every step of the task sees them. */
  attachmentIds: attachmentIdsSchema.optional(),
  /** The acceptance checklist (31 §2.1); its first version is saved with the task. */
  requirements: requirementItemsInputSchema.optional(),
});
export type CreateTaskRequest = z.infer<typeof createTaskRequestSchema>;

/** A node's latest `submit_result` input as stored (10 §nodes `result`). */
export const nodeResultSchema = submitResultInputSchema.extend({
  performanceRun: performanceRunSchema.optional(),
  browserCaseReport: browserCaseReportSchema.optional(),
  reviewReport: taskCodeReviewReportSchema.optional(),
  comparisonSelection: z.array(z.int().positive()).optional(),
  comparisonReplayBindings: replayBindingsSchema.optional(),
  replayEvidence: replayEvidenceSchema.optional(),
  replayDispositions: z.array(replayDispositionSchema).optional(),
  handoffAttemptId: z.string().optional(),
  handoffCommitSha: z.string().optional(),
});
export type NodeResult = z.infer<typeof nodeResultSchema>;

const autoSelectionSchema = z.object({
  source: z.enum(['idea', 'fallback']),
  reason: z.string(),
  configurations: z.array(z.string()),
});

/** One acceptance check of a node's latest verification (10 §nodes `check_results`). */
export const checkResultSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal(AcceptanceCheckKind.DiffScope),
    passed: z.boolean(),
    outside: z.array(z.string()),
    output: z.string(),
    unrunnable: z.null(),
    skipped: z.literal(false),
  }),
  z.object({
    kind: z.literal(AcceptanceCheckKind.Command),
    command: z.string(),
    autoSelection: autoSelectionSchema.optional(),
    passed: z.boolean(),
    /** Combined stdout and stderr, cut to its last ACCEPTANCE_OUTPUT_MAX_CHARS characters. */
    output: z.string(),
    /** Null when the command did not exit by itself (timeout). */
    exitCode: z.number().nullable(),
    timedOut: z.boolean(),
    /** The app's environment could not run the command's program (D116); null for a check that ran. */
    unrunnable: z.object({ program: z.string(), reason: checkUnrunnableReasonSchema }).nullable().default(null),
    /** The user skipped the check after it could not run (D116): not run, does not hold the step back. */
    skipped: z.boolean().default(false),
  }),
  z.object({
    kind: z.literal(AcceptanceCheckKind.Browser),
    passed: z.boolean(),
    /** One entry per page and viewport (29 §7.4). */
    pages: z.array(
      z.object({
        path: z.string(),
        viewport: viewportPresetSchema,
        /** The main document's status; null when it did not load. */
        httpStatus: z.number().int().nullable(),
        errors: z.array(z.object({ kind: pageCheckErrorSchema, message: z.string(), source: z.string().nullable() })),
        warnings: z.array(z.object({ kind: pageCheckWarningSchema, message: z.string() })),
        /** Under `runs/<taskId>/browser/`; null when the page could not be captured. */
        screenshot: z.string().nullable(),
      }),
    ),
    /** What the AI is told (its feedback when the check fails). */
    output: z.string(),
    /** The preview could not run (D116): not the change's fault. */
    unrunnable: z.object({ reason: pageCheckUnrunnableSchema, logTail: z.string() }).nullable(),
    skipped: z.boolean(),
  }),
  z.object({
    kind: z.literal(AcceptanceCheckKind.AiReview),
    focus: z.string().nullable(),
    passed: z.boolean(),
    /** The review summary, or why the review did not complete. */
    output: z.string(),
    attemptId: z.string(),
    issues: z.array(reviewIssueSchema),
  }),
]);
export type CheckResult = z.infer<typeof checkResultSchema>;

export const nodeSummarySchema = z.object({
  id: z.string(),
  key: z.string(),
  title: z.string(),
  roleKey: z.string(),
  roleName: z.string(),
  kind: nodeKindSchema,
  status: nodeStatusSchema,
  dependsOn: z.array(z.string()),
  /** Budget used (09 §3). */
  attemptCount: z.number(),
  resultSummary: z.string().nullable(),
  position: z.number(),
  startedAt: z.number().nullable(),
  finishedAt: z.number().nullable(),
});
export type NodeSummaryDTO = z.infer<typeof nodeSummarySchema>;

export const nodeDetailSchema = nodeSummarySchema.extend({
  taskId: z.string(),
  instructions: z.string(),
  acceptance: nodeAcceptanceSchema,
  result: nodeResultSchema.nullable(),
  checkResults: z.array(checkResultSchema).nullable(),
  retryFeedback: z.string().nullable(),
  commitSha: z.string().nullable(),
  /** Execute and review attempts, oldest first. */
  attempts: z.array(attemptSummarySchema),
});
export type NodeDetailDTO = z.infer<typeof nodeDetailSchema>;

export const planSummarySchema = z.object({
  id: z.string(),
  version: z.number(),
  status: planStatusSchema,
  source: planSourceSchema,
  summary: z.string().nullable(),
  assumptions: z.array(z.string()),
  /** The user feedback this version answers (re-planning). */
  feedback: z.string().nullable(),
  createdAt: z.number(),
  confirmedAt: z.number().nullable(),
});
export type PlanSummaryDTO = z.infer<typeof planSummarySchema>;

export const planSchema = planSummarySchema.extend({ graph: planGraphSchema });
export type PlanDTO = z.infer<typeof planSchema>;

/** `PUT /tasks/:id/plan/draft` (11 §6): a user-edited plan, based on the task's latest plan version. */
export const saveDraftPlanRequestSchema = z.object({
  id: z.string(),
  baseVersion: z.number().int().min(1),
  graph: planGraphSchema,
});
export type SaveDraftPlanRequest = z.infer<typeof saveDraftPlanRequestSchema>;

/** Result card data, written when the task reaches review (M3-10). */
export const taskResultSchema = z.object({
  performanceDiagnosis: performanceDiagnosisSchema.optional(),
  performanceOptimization: z.object({ baseline: performanceRunSchema, candidate: performanceRunSchema }).optional(),
  browserCaseReport: browserCaseReportSchema.optional(),
  /** The current frontend result is an iteration until the final verification step passes. */
  frontendVerified: z.boolean().optional(),
  /** Composed from the node summaries; for report workflows, the report itself. */
  summary: z.string(),
  filesChanged: z.number(),
  insertions: z.number(),
  deletions: z.number(),
  files: z.array(diffFileSchema),
  checks: z.array(
    z.object({
      nodeKey: z.string(),
      nodeTitle: z.string(),
      /** Snapshot of the check at the time this result was computed; absent in older results. */
      evidence: checkResultSchema.optional(),
      evidenceId: z.string().optional(),
      autoSelection: autoSelectionSchema.optional(),
      nodeId: z.string().optional(),
      commitSha: z.string().nullable().optional(),
      kind: acceptanceCheckKindSchema,
      passed: z.boolean(),
      /** A command check's command (results written before D116 have none). */
      command: z.string().nullable().default(null),
      /** Skipped by the user, so not verified (D116; a page check, 29 §7.4). */
      skipped: z.boolean().default(false),
    }),
  ),
  nodeSummaries: z.array(z.object({ key: z.string(), title: z.string(), summary: z.string() })),
  /** Assumptions made without asking: plan, node results and questions the model answered itself. */
  assumptions: z.array(z.string()),
});
export type TaskResultDTO = z.infer<typeof taskResultSchema>;

export const taskSummarySchema = z.object({
  id: z.string(),
  key: z.string(),
  title: z.string(),
  status: taskStatusSchema,
  displayGroup: taskDisplayGroupSchema,
  project: z.object({ id: z.string(), name: z.string() }),
  workflow: z.object({ id: z.string(), key: z.string(), name: z.string() }),
  /** Titles of the steps in progress, joined; null when none. */
  currentStep: z.string().nullable(),
  /** Latest `report_progress` line of an active attempt (D41). */
  progress: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  startedAt: z.number().nullable(),
  finishedAt: z.number().nullable(),
  /** When the task was archived (42, D218); null when it is not. */
  archivedAt: z.number().nullable(),
});
export type TaskSummaryDTO = z.infer<typeof taskSummarySchema>;

/** `TaskDetailDTO` (11 §5.2). */
export const testLinkSchema = z.object({
  sourceId: z.string(),
  taskId: z.string(),
  kind: z.enum(['repair', 'rerun']),
  executionIds: z.array(z.string()),
});
export const taskDetailSchema = taskSummarySchema.extend({
  performanceOptimization: performanceOptimizationInputSchema.optional(),
  permissionMode: permissionModeSchema.optional(),
  testLinks: z.array(testLinkSchema).optional(),
  browserCase: browserCaseSchema.optional(),
  browserCaseHandoff: browserCaseHandoffSchema.optional(),
  browserTest: browserTestScopeSchema.optional(),
  functionalTest: functionalTestScopeSchema.optional(),
  skills: z.array(skillRefSchema).optional(),
  comparisonReview: z
    .object({
      nodeId: z.string(),
      submittedAttempt: z.number(),
      rows: z.array(transactionRowSchema),
      replay: z.array(replaySelectionSchema.safeExtend({ title: z.string() })).optional(),
    })
    .optional(),
  comparisonReport: comparisonReportSchema.optional(),
  comparisonReplayReport: z
    .object({
      nodeId: z.string(),
      evidence: replayEvidenceSchema,
      dispositions: z.array(replayDispositionSchema),
    })
    .optional(),
  comparisonSourceReport: z.object({ taskId: z.string(), nodeId: z.string(), staticCommit: z.string() }).optional(),
  requirement: z.string(),
  failedPhase: taskFailedPhaseSchema.nullable(),
  failure: errorInfoSchema.nullable(),
  workflow: z.object({
    id: z.string(),
    key: z.string(),
    name: z.string(),
    version: z.number(),
    planning: workflowPlanningSchema,
    deliverable: workflowDeliverableSchema,
  }),
  checkpoints: checkpointsSchema,
  comparison: z
    .object({
      oldProject: z.object({ id: z.string(), name: z.string() }),
      oldRef: z.string(),
      oldCommit: z.string().nullable(),
      structured: z.literal(true).optional(),
    })
    .optional(),
  git: z.object({
    baseBranch: z.string(),
    baseCommit: z.string().nullable(),
    branch: z.string().nullable(),
    worktreePath: z.string().nullable(),
    worktreeStatus: worktreeStatusSchema.nullable(),
  }),
  /** The confirmed plan; while `plan_review`, the draft waiting for confirmation. */
  plan: planSchema.nullable(),
  /** While `paused`: the adjusted plan waiting for confirmation (M5-02). */
  draftPlan: planSchema.nullable(),
  nodes: z.array(nodeSummarySchema),
  activeAttempts: z.array(attemptSummarySchema),
  artifact: artifactTaskSchema.optional(),
  proposal: z.object({ text: z.string().nullable() }).optional(),
  codeReview: z
    .object({
      requireDiff: z.literal(true).optional(),
      draft: taskCodeReviewReportSchema.optional(),
      report: taskCodeReviewReportSchema.nullable(),
      summary: z.string().nullable(),
    })
    .optional(),
  frontend: z.object({ verified: z.boolean(), rounds: z.array(frontendRoundSchema) }).optional(),
  openInbox: z.array(inboxItemSchema),
  result: taskResultSchema.nullable(),
  /** The latest merge or pull request (M4). */
  lastDelivery: deliverySchema.nullable(),
  /** The pull request the task was delivered as, if any; it stays across review rounds (21 §5). */
  pullRequest: taskPullRequestSchema.nullable(),
  /** Files attached to the requirement, then to each change asked for (30 §2.2). */
  attachments: z.array(attachmentSchema),
});
export type TaskDetailDTO = z.infer<typeof taskDetailSchema>;

/** Opaque to clients: where the previous page ended (`<updatedAt>.<seq>` of its last task). */
export const taskCursorSchema = z.string().regex(/^\d+\.\d+$/);

export const listTasksQuerySchema = z.object({
  projectId: z.string().optional(),
  status: taskStatusSchema.optional(),
  displayGroup: taskDisplayGroupSchema.optional(),
  /** false (default): tasks that are not archived; true: only archived ones (D219). */
  archived: z.union([z.boolean(), z.stringbool()]).default(false),
  limit: z.coerce.number().int().min(1).max(LIST_PAGE_MAX).default(LIST_PAGE_DEFAULT),
  cursor: taskCursorSchema.optional(),
});
export type ListTasksQuery = z.infer<typeof listTasksQuerySchema>;

/** One `task_events` row (10 §task_events). */
export const taskEventSchema = z.object({
  id: z.number(),
  entity: taskEventEntitySchema,
  entityId: z.string(),
  type: z.string(),
  fromStatus: z.string().nullable(),
  toStatus: z.string().nullable(),
  payload: z.record(z.string(), z.unknown()).nullable(),
  createdAt: z.number(),
});
export type TaskEventDTO = z.infer<typeof taskEventSchema>;
