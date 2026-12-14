import { sql } from 'drizzle-orm';
import { integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { projectsTable } from '../projects/projects.table.ts';
import { rolesTable } from '../roles/roles.table.ts';

export const userSkillsTable = sqliteTable(
  'user_skills',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    description: text('description').notNull(),
    source: text('source').notNull(),
    version: integer('version').notNull(),
    assistantAuto: integer('assistant_auto', { mode: 'boolean' }).notNull().default(false),
    // 项目删除不能将原项目专用的包变为全局可见。
    projectId: text('project_id'),
    origin: text('origin'),
    assistantEnabled: integer('assistant_enabled', { mode: 'boolean' }).notNull().default(true),
  },
  (t) => [uniqueIndex('user_skills_name_idx').on(t.name)],
);

// 每个角色单独授权。空项目表示所有项目，删除某个项目时只能删除该项目的授权。
export const skillRoleGrantsTable = sqliteTable(
  'skill_role_grants',
  {
    skillId: text('skill_id')
      .notNull()
      .references(() => userSkillsTable.id, { onDelete: 'cascade' }),
    projectId: text('project_id').references(() => projectsTable.id, { onDelete: 'cascade' }),
    roleId: text('role_id')
      .notNull()
      .references(() => rolesTable.id, { onDelete: 'cascade' }),
  },
  (t) => [
    uniqueIndex('skill_role_grants_project').on(t.skillId, t.projectId, t.roleId),
    uniqueIndex('skill_role_grants_global').on(t.skillId, t.roleId).where(sql`${t.projectId} IS NULL`),
  ],
);

// 原流程绑定仅在原范围内生效，用户明确转换后才改为角色授权。
export const projectSkillBindingsTable = sqliteTable(
  'project_skill_bindings',
  {
    projectId: text('project_id')
      .notNull()
      .references(() => projectsTable.id, { onDelete: 'cascade' }),
    workflowKey: text('workflow_key').notNull(),
    skillId: text('skill_id')
      .notNull()
      .references(() => userSkillsTable.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    /** JSON 角色 ID 列表。null 表示流程的所有角色。 */
    roleIds: text('role_ids'),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.workflowKey, t.skillId] })],
);

// 删除库条目不删除历史记录，任务和消息可继续引用。
export const skillVersionsTable = sqliteTable(
  'skill_versions',
  {
    skillId: text('skill_id').notNull(),
    version: integer('version').notNull(),
    paths: text('paths').notNull(),
    origin: text('origin'),
  },
  (t) => [primaryKey({ columns: [t.skillId, t.version] })],
);
