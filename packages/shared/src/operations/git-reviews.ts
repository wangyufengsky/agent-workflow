import { z } from 'zod';
import {
  gitReviewEvidenceSchema,
  gitReviewFocusSchema,
  gitReviewSchema,
  gitReviewTargetInputSchema,
} from '../contracts/api/git.ts';
import { EntityKind, InputRef } from '../enums/entity.ts';
import { diffSideSchema, gitFindingStatusSchema } from '../enums/git.ts';
import { OperationRisk, permissionModeSchema } from '../enums/system.ts';
import { defineOperationContract } from './define.ts';

// AI reviews in the Git workbench (27 §4, D109): read-only, structured findings.
const common = { expose: { palette: false, assistant: true }, credentialFields: [] } as const;
const projectId = z.string().min(1).describe('The owning projectId. Workspace IDs belong in target.workspaceId.');

export const startGitReviewOp = defineOperationContract({
  ...common,
  id: 'gitReviews.start',
  projectContext: 'id',
  refs: { id: InputRef.Project },
  title: 'op.gitReviews.start',
  description:
    'Review uncommitted changes, a commit, a branch or a merge-base range read-only, or compare two commit endpoints directly',
  assistantOmit: ['permissionMode'],
  input: z.strictObject({
    id: projectId,
    target: gitReviewTargetInputSchema,
    focus: gitReviewFocusSchema.optional(),
    permissionMode: permissionModeSchema.optional(),
  }),
  output: gitReviewSchema,
  // Starts a model session that reads the repository and uses model quota.
  risk: OperationRisk.Write,
  produces: { kind: EntityKind.GitReview, ref: (r) => ({ id: r.id, title: r.label }) },
  http: { method: 'POST', path: '/projects/:id/git/reviews', status: 201 },
});

export const listGitReviewsOp = defineOperationContract({
  ...common,
  id: 'gitReviews.list',
  projectContext: 'id',
  title: 'op.gitReviews.list',
  description: 'AI reviews of the project, newest first; `to` limits them to reviews of that commit',
  input: z.strictObject({
    id: projectId,
    to: z
      .string()
      .min(1)
      .optional()
      .describe('Only reports whose committed destination is this revision. Omit for recent reviews of every type.'),
  }),
  output: z.object({ items: z.array(gitReviewSchema) }),
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/projects/:id/git/reviews' },
});

export const getGitReviewOp = defineOperationContract({
  ...common,
  id: 'gitReviews.get',
  title: 'op.gitReviews.get',
  description: 'One AI review with its findings',
  input: z.object({ reviewId: z.string() }),
  output: gitReviewSchema,
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/git/reviews/:reviewId' },
});

export const setGitReviewPermissionModeOp = defineOperationContract({
  ...common,
  id: 'gitReviews.setPermissionMode',
  title: 'op.gitReviews.setPermissionMode',
  description: 'Set the approval policy for subsequent requests in an active Git review',
  input: z.object({ reviewId: z.string(), permissionMode: permissionModeSchema }),
  output: gitReviewSchema,
  http: { method: 'PATCH', path: '/git/reviews/:reviewId/permission-mode' },
  risk: OperationRisk.Critical,
  expose: { palette: false, assistant: false },
});

export const stopGitReviewOp = defineOperationContract({
  ...common,
  id: 'gitReviews.stop',
  refs: { reviewId: InputRef.GitReview },
  title: 'op.gitReviews.stop',
  description: 'Stop a review that is still running',
  input: z.object({ reviewId: z.string() }),
  output: gitReviewSchema,
  risk: OperationRisk.Write,
  http: { method: 'POST', path: '/git/reviews/:reviewId/stop' },
});

export const updateGitFindingStatusOp = defineOperationContract({
  ...common,
  expose: { palette: false, assistant: false },
  id: 'gitReviews.updateFindingStatus',
  title: 'op.gitReviews.updateFindingStatus',
  description: 'Record the human disposition of a Git review finding',
  input: z.object({ reviewId: z.string().min(1), findingId: z.string().min(1), status: gitFindingStatusSchema }),
  output: gitReviewSchema,
  risk: OperationRisk.Write,
  http: { method: 'PATCH', path: '/git/reviews/:reviewId/findings/:findingId' },
});

export const exportGitReviewOp = defineOperationContract({
  ...common,
  expose: { palette: false, assistant: false },
  id: 'gitReviews.export',
  title: 'op.gitReviews.export',
  description: 'Export a Git review as a self-contained offline HTML report',
  input: z.object({ reviewId: z.string().min(1), targetDir: z.string().min(1), overwrite: z.boolean().optional() }),
  output: z.object({ path: z.string() }),
  risk: OperationRisk.Write,
  http: { method: 'POST', path: '/git/reviews/:reviewId/export' },
});

export const readGitReviewEvidenceOp = defineOperationContract({
  ...common,
  expose: { palette: false, assistant: false },
  id: 'gitReviews.readEvidence',
  title: 'op.gitReviews.readEvidence',
  description: 'Read source evidence and the diff on the recorded Git review baseline',
  input: z.object({ reviewId: z.string().min(1), path: z.string().min(1), side: diffSideSchema }),
  output: gitReviewEvidenceSchema,
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/git/reviews/:reviewId/evidence' },
});
