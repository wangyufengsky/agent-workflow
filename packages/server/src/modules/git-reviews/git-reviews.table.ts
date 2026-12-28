import { type DesignKnowledgeMatch, type GitReviewTarget, PermissionMode } from '@aw/shared';
import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { attemptsTable } from '../attempts/attempts.table.ts';
import { projectDesignsTable } from '../designs/designs.table.ts';
import { projectsTable } from '../projects/projects.table.ts';

/** 10 §git_reviews: an AI review in the Git workbench (27 §7.2); its status is its attempt's. */
export const gitReviewsTable = sqliteTable(
  'git_reviews',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projectsTable.id, { onDelete: 'cascade' }),
    target: text('target').$type<GitReviewTarget>().notNull(),
    /** A branch name or a short SHA, for display. */
    label: text('label').notNull(),
    fromSha: text('from_sha').notNull(),
    /** For a commit: which parent (1-based) it is compared with, so that it can be reviewed against it again. */
    parent: integer('parent'),
    /** 工作树的未提交改动没有目标提交。 */
    toSha: text('to_sha'),
    /** 版本化的工作树来源。历史报告没有来源记录。 */
    checkout: text('checkout'),
    focus: text('focus'),
    permissionMode: text('permission_mode').$type<PermissionMode>().notNull().default(PermissionMode.Ask),
    attemptId: text('attempt_id')
      .notNull()
      .references(() => attemptsTable.id),
    /** JSON `DiffFile[]`: the changed files when the review started. */
    files: text('files').notNull(),
    summary: text('summary'),
    /** JSON `GitFindingDTO[]`, written with the summary by `submit_findings`. */
    findings: text('findings'),
    createdAt: integer('created_at').notNull(),
    finishedAt: integer('finished_at'),
    designId: text('design_id').references(() => projectDesignsTable.id, { onDelete: 'set null' }),
    designSnapshotSha: text('design_snapshot_sha'),
    designMatch: text('design_match').$type<Exclude<DesignKnowledgeMatch, 'missing'>>(),
    impacts: text('impacts'),
    impactTruncated: integer('impact_truncated', { mode: 'boolean' }),
    regressionChecks: text('regression_checks'),
    comparison: text('comparison'),
  },
  (t) => [
    index('git_reviews_project_idx').on(t.projectId, t.createdAt),
    index('git_reviews_attempt_idx').on(t.attemptId),
  ],
);
