import { type UserSkillDTO, workflowSkillScopeSchema } from '@aw/shared';
import { and, desc, eq, inArray, isNull, or } from 'drizzle-orm';
import { z } from 'zod';
import type { DbExecutor } from '../../core/db/database.ts';
import {
  projectSkillBindingsTable as bindings,
  skillRoleGrantsTable as grants,
  userSkillsTable as skills,
  skillVersionsTable as versions,
} from './skills.table.ts';

function userSkill({ projectId, origin, ...row }: typeof skills.$inferSelect) {
  return { ...row, ...(projectId === null ? {} : { projectId }), ...(origin === null ? {} : { origin }) };
}
export type SkillGrant = typeof grants.$inferSelect;
type BindingRow = typeof bindings.$inferSelect;
export type SkillBindingRow = Omit<BindingRow, 'roleIds'> & { roleIds: string[] | null };
const bindingOf = ({ roleIds, ...row }: BindingRow): SkillBindingRow => ({
  ...row,
  roleIds: roleIds === null ? null : workflowSkillScopeSchema.shape.roleIds.parse(JSON.parse(roleIds)),
});
const whereBinding = ({
  projectId,
  workflowKey,
  skillId,
}: Pick<SkillBindingRow, 'projectId' | 'workflowKey' | 'skillId'>) =>
  and(eq(bindings.projectId, projectId), eq(bindings.workflowKey, workflowKey), eq(bindings.skillId, skillId));

export function createSkillsRepo(db: DbExecutor) {
  const byProjectWorkflow = (projectId: string, workflowKey: string) =>
    and(eq(bindings.projectId, projectId), eq(bindings.workflowKey, workflowKey));

  function insertBindings(rows: SkillBindingRow[]) {
    if (rows.length === 0) return;
    db.insert(bindings)
      .values(
        rows.map(({ roleIds, ...row }) => ({
          ...row,
          roleIds: roleIds === null ? null : JSON.stringify(roleIds),
        })),
      )
      .run();
  }

  return {
    list: () => db.select().from(skills).orderBy(skills.name).all().map(userSkill),
    legacy: () =>
      db
        .select({ skill: skills })
        .from(skills)
        .leftJoin(versions, and(eq(versions.skillId, skills.id), eq(versions.version, skills.version)))
        .where(isNull(versions.skillId))
        .all()
        .map(({ skill }) => userSkill(skill)),
    automatic: () => db.select().from(skills).where(eq(skills.assistantAuto, true)).all().map(userSkill),
    versions: (id: string) =>
      db
        .select({ version: versions.version })
        .from(versions)
        .where(eq(versions.skillId, id))
        .orderBy(desc(versions.version))
        .all()
        .map((item) => item.version),
    version(id: string, version: number) {
      const row = db
        .select()
        .from(versions)
        .where(and(eq(versions.skillId, id), eq(versions.version, version)))
        .get();
      return row && { paths: z.array(z.string()).parse(JSON.parse(row.paths)), origin: row.origin };
    },
    insertVersion(skill: UserSkillDTO, paths: string[]) {
      db.insert(versions)
        .values({
          skillId: skill.id,
          version: skill.version,
          origin: skill.origin ?? null,
          paths: JSON.stringify(paths),
        })
        .run();
    },
    find(id: string) {
      const row = db.select().from(skills).where(eq(skills.id, id)).get();
      return row && userSkill(row);
    },
    byName: (name: string) => db.select().from(skills).where(eq(skills.name, name)).get(),
    many: (ids: string[]) => db.select().from(skills).where(inArray(skills.id, ids)).all().map(userSkill),
    insert: (skill: UserSkillDTO) => db.insert(skills).values(skill).run(),
    update: ({ id, ...values }: UserSkillDTO) => db.update(skills).set(values).where(eq(skills.id, id)).run(),
    setAssistantEnabled: (id: string, assistantEnabled: boolean, assistantAuto: boolean) =>
      db.update(skills).set({ assistantEnabled, assistantAuto }).where(eq(skills.id, id)).run(),
    remove: (id: string) => db.delete(skills).where(eq(skills.id, id)).run(),
    grants: (projectId?: string) =>
      db
        .select()
        .from(grants)
        .where(projectId === undefined ? undefined : or(isNull(grants.projectId), eq(grants.projectId, projectId)))
        .orderBy(grants.skillId, grants.projectId, grants.roleId)
        .all(),
    replaceGrants(skillId: string, rows: SkillGrant[]) {
      db.delete(grants).where(eq(grants.skillId, skillId)).run();
      if (rows.length > 0) db.insert(grants).values(rows).run();
    },
    allBindings: () =>
      db
        .select()
        .from(bindings)
        .orderBy(bindings.projectId, bindings.workflowKey, bindings.position)
        .all()
        .map(bindingOf),
    projectBindings: (projectId: string) =>
      db
        .select()
        .from(bindings)
        .where(eq(bindings.projectId, projectId))
        .orderBy(bindings.workflowKey, bindings.position)
        .all()
        .map(bindingOf),
    workflowBindings: (projectId: string, workflowKey: string) =>
      db
        .select()
        .from(bindings)
        .where(byProjectWorkflow(projectId, workflowKey))
        .orderBy(bindings.position)
        .all()
        .map(bindingOf),
    replaceWorkflowBindings(projectId: string, workflowKey: string, rows: SkillBindingRow[]) {
      db.delete(bindings).where(byProjectWorkflow(projectId, workflowKey)).run();
      insertBindings(rows);
    },
    replaceSkillBindings(skillId: string, rows: SkillBindingRow[]) {
      db.delete(bindings).where(eq(bindings.skillId, skillId)).run();
      insertBindings(rows);
    },
    setBindingRoles(binding: SkillBindingRow, roleIds: string[]) {
      const where = whereBinding(binding);
      if (roleIds.length === 0) db.delete(bindings).where(where).run();
      else
        db.update(bindings)
          .set({ roleIds: JSON.stringify(roleIds) })
          .where(where)
          .run();
    },
    releaseWorkflow: (workflowKey: string) => db.delete(bindings).where(eq(bindings.workflowKey, workflowKey)).run(),
  };
}
