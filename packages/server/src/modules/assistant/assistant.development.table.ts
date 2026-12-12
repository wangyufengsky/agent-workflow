import type { DevelopmentRole, DevelopmentWorkspaceKind } from '@aw/shared';
import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { projectsTable } from '../projects/projects.table.ts';

// 不级联删除工作区。项目移除后仍须保留历史归属和未交付的分支。
export const assistantWorkspacesTable = sqliteTable(
  'assistant_workspaces',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').notNull(),
    kind: text('kind').$type<DevelopmentWorkspaceKind>().notNull(),
    directory: text('directory').notNull(),
    repoPath: text('repo_path').notNull(),
    branch: text('branch'),
    baseSha: text('base_sha').notNull(),
    originalPaths: text('original_paths').notNull(),
    createdAt: integer('created_at').notNull(),
    // 文件系统身份在 worktree 登记完成后写入；保留创建意向以核对中断的 Git 操作。
    identity: text('identity'),
    problem: text('problem'),
    releasedAt: integer('released_at'),
  },
  (t) => [index('assistant_workspace_project_idx').on(t.projectId)],
);

export const developmentTrustTable = sqliteTable('assistant_development_trust', {
  projectId: text('project_id')
    .primaryKey()
    .references(() => projectsTable.id, { onDelete: 'cascade' }),
  repoPath: text('repo_path').notNull(),
});

export const developmentAgentsTable = sqliteTable('assistant_development_agents', {
  id: text('id').primaryKey(),
  projectId: text('project_id'),
  name: text('name').notNull(),
  description: text('description').notNull(),
  role: text('role').$type<DevelopmentRole>().notNull(),
  prompt: text('prompt').notNull(),
  model: text('model'),
  variant: text('variant'),
});
