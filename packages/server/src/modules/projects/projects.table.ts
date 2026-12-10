import { type HostingProvider, PROJECT_DEFAULT_ACCEPTANCE_MODE, type ProjectAcceptanceMode } from '@aw/shared';
import { integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { credentialsTable } from '../credentials/index.ts';

export const projectsTable = sqliteTable('projects', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  /** Directory name under the worktree root. */
  slug: text('slug').notNull().unique(),
  /** Repository root, symlinks resolved. */
  repoPath: text('repo_path').notNull().unique(),
  defaultBranch: text('default_branch').notNull(),
  acceptanceMode: text('acceptance_mode')
    .$type<ProjectAcceptanceMode>()
    .notNull()
    .default(PROJECT_DEFAULT_ACCEPTANCE_MODE),
  checkCommand: text('check_command'),
  perfCommand: text('perf_command'),
  replayCommand: text('replay_command'),
  /** `ProjectPreview` as JSON (29 §4.1); null when the project has no preview. */
  preview: text('preview'),
  hostingProvider: text('hosting_provider').$type<HostingProvider>(),
  hostingBaseUrl: text('hosting_base_url'),
  hostingRepo: text('hosting_repo'),
  hostingCredentialId: text('hosting_credential_id').references(() => credentialsTable.id, { onDelete: 'set null' }),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

/** 10 §project_bash_rules: bash patterns the user always allowed for the project's AI sessions (D101). */
export const projectBashRulesTable = sqliteTable(
  'project_bash_rules',
  {
    projectId: text('project_id')
      .notNull()
      .references(() => projectsTable.id, { onDelete: 'cascade' }),
    /** opencode wildcard, e.g. `unzip *`. */
    pattern: text('pattern').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.pattern] })],
);

/** Last runtime check, including its immutable configuration snapshot. */
export const projectRuntimeChecksTable = sqliteTable('project_runtime_checks', {
  projectId: text('project_id')
    .primaryKey()
    .notNull()
    .references(() => projectsTable.id, { onDelete: 'cascade' }),
  result: text('result').notNull(),
});
