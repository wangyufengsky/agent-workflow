import type { SaveDevelopmentAgent } from '@aw/shared';
import { DevelopmentWorkspaceKind } from '@aw/shared';
import { and, desc, eq, inArray, isNull, or } from 'drizzle-orm';
import { z } from 'zod';
import type { DbExecutor } from '../../core/db/database.ts';
import {
  developmentAgentsTable as agents,
  developmentTrustTable as trust,
  assistantWorkspacesTable as workspaces,
} from './assistant.development.table.ts';
import { assistantConversationsTable as conversations } from './assistant.table.ts';

type Row = typeof workspaces.$inferSelect;
const paths = z.array(z.string());
const decode = (row: Row) => ({ ...row, originalPaths: paths.parse(JSON.parse(row.originalPaths)) });
export type WorkspaceRecord = ReturnType<typeof decode>;
const profile = ({ model, variant, projectId, ...row }: typeof agents.$inferSelect) => ({
  ...row,
  ...(projectId !== null && { projectId }),
  modelPreference: model === null ? null : { model, variant },
});
export function createDevelopmentRepo(db: DbExecutor) {
  return {
    agents: (projectId?: string) =>
      db
        .select()
        .from(agents)
        .where(projectId === undefined ? undefined : or(isNull(agents.projectId), eq(agents.projectId, projectId)))
        .orderBy(agents.name)
        .all()
        .map(profile),
    agent(id: string) {
      const row = db.select().from(agents).where(eq(agents.id, id)).get();
      return row && profile(row);
    },
    save(id: string, { name, description, prompt, role, modelPreference, projectId }: SaveDevelopmentAgent) {
      const row = {
        name,
        description,
        prompt,
        role,
        projectId: projectId ?? null,
        model: modelPreference?.model ?? null,
        variant: modelPreference?.variant ?? null,
      };
      db.insert(agents)
        .values({ id, ...row })
        .onConflictDoUpdate({ target: agents.id, set: row })
        .run();
    },
    removeAgent: (id: string) => db.delete(agents).where(eq(agents.id, id)).run(),
    owners: (id: string) => db.select().from(conversations).where(eq(conversations.agentId, id)).all(),
    trusts: () => db.select().from(trust).all(),
    trust: (projectId: string, repoPath: string, allow: boolean) =>
      allow
        ? db
            .insert(trust)
            .values({ projectId, repoPath })
            .onConflictDoUpdate({ target: trust.projectId, set: { repoPath } })
            .run()
        : db.delete(trust).where(eq(trust.projectId, projectId)).run(),
    trusted: (projectId: string, repoPath: string) =>
      db
        .select()
        .from(trust)
        .where(and(eq(trust.projectId, projectId), eq(trust.repoPath, repoPath)))
        .get() !== undefined,
    activeWorkspaces: (projectId?: string) =>
      db
        .select()
        .from(workspaces)
        .where(
          and(
            projectId ? eq(workspaces.projectId, projectId) : undefined,
            isNull(workspaces.releasedAt),
            or(
              eq(workspaces.kind, DevelopmentWorkspaceKind.Isolated),
              inArray(workspaces.id, db.select({ id: conversations.workspaceId }).from(conversations)),
            ),
          ),
        )
        .all()
        .map(decode),
    byIds: (ids: string[]) => db.select().from(workspaces).where(inArray(workspaces.id, ids)).all().map(decode),
    all: (projectId?: string) =>
      db
        .select()
        .from(workspaces)
        .where(projectId === undefined ? undefined : eq(workspaces.projectId, projectId))
        .orderBy(desc(workspaces.createdAt))
        .all()
        .map(decode),
    get(id: string) {
      const row = db.select().from(workspaces).where(eq(workspaces.id, id)).get();
      return row && decode(row);
    },
    insert(row: WorkspaceRecord) {
      db.insert(workspaces)
        .values({ ...row, originalPaths: JSON.stringify(row.originalPaths) })
        .run();
    },
    record(id: string, changes: Partial<Pick<Row, 'identity' | 'problem' | 'releasedAt'>>) {
      db.update(workspaces).set(changes).where(eq(workspaces.id, id)).run();
    },
    hasDirectory: (directory: string) =>
      db
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(and(eq(workspaces.directory, directory), isNull(workspaces.releasedAt)))
        .get() !== undefined,
    ownersByProject: (projectId: string) =>
      db
        .select({ id: conversations.id, title: conversations.title, workspaceId: conversations.workspaceId })
        .from(conversations)
        .where(eq(conversations.projectId, projectId))
        .all(),
    associated: (workspaceId: string) =>
      db
        .select({ id: conversations.id, title: conversations.title })
        .from(conversations)
        .where(eq(conversations.workspaceId, workspaceId))
        .all(),
  };
}
export type DevelopmentRepo = ReturnType<typeof createDevelopmentRepo>;
