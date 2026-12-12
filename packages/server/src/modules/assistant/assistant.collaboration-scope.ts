import {
  AppError,
  DevelopmentRole,
  ErrorCode,
  MCP_ASSISTANT_SERVER_NAME,
  MCP_SERVER_NAME,
  PermissionMode,
  workspaceToolNamesSchema,
} from '@aw/shared';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { DbExecutor } from '../../core/db/database.ts';
import {
  assistantMcpGrantsTable as grants,
  assistantDelegationsTable as jobs,
} from './assistant.collaboration.table.ts';
import { developmentAgentsTable } from './assistant.development.table.ts';
import { assistantConversationsTable as chats } from './assistant.table.ts';

const level = { [PermissionMode.Ask]: 0, [PermissionMode.Assisted]: 1, [PermissionMode.Full]: 2 };
export const denied = () =>
  new AppError(ErrorCode.AssistantDelegationScope, 'Delegation would exceed the selected workspace or role');
export const jobFor = (db: DbExecutor, id: string) => db.select().from(jobs).where(eq(jobs.childId, id)).get();

export function assertDelegationScope(
  db: DbExecutor,
  id: string | string[],
  role: DevelopmentRole | undefined,
  mode?: PermissionMode,
) {
  const ids = typeof id === 'string' ? [id] : id;
  // 同层委派一次读取。仅调整只读角色时，父级限制不会扩大。
  let layer = ids;
  while (layer.length && (role === DevelopmentRole.Build || mode !== undefined)) {
    const parents = db
      .select({
        parentId: jobs.parentId,
        role: jobs.role,
        mode: jobs.mode,
        parentAgent: chats.agentId,
        parentRole: developmentAgentsTable.role,
        parentMode: chats.permissionMode,
      })
      .from(jobs)
      .innerJoin(chats, eq(chats.id, jobs.parentId))
      .leftJoin(developmentAgentsTable, eq(chats.agentId, developmentAgentsTable.id))
      .where(inArray(jobs.childId, layer))
      .all();
    for (const parent of parents) {
      if (
        (mode !== undefined && level[mode] > Math.min(level[parent.mode], level[parent.parentMode])) ||
        (role === DevelopmentRole.Build &&
          (parent.role !== DevelopmentRole.Build ||
            (parent.parentRole ?? parent.parentAgent) !== DevelopmentRole.Build))
      )
        throw denied();
    }
    layer = [...new Set(parents.map((p) => p.parentId))];
  }
  const active = db
    .select({ role: jobs.role, mode: jobs.mode })
    .from(jobs)
    .where(and(inArray(jobs.parentId, ids), isNull(jobs.finishedAt)))
    .all();
  if (
    active.some(
      (child) =>
        (mode !== undefined && level[mode] < level[child.mode]) ||
        (child.role === DevelopmentRole.Build && role !== DevelopmentRole.Build),
    )
  )
    throw denied();
}

export const toolName = (name: string) => name.replace(/[^a-zA-Z0-9_-]/g, '_');
export const workspaceToolName = (server: string, tool: string) => toolName(server) + '_' + toolName(tool);
export function isExternal(name: string) {
  const prefix = toolName(name);
  return ![MCP_SERVER_NAME, MCP_ASSISTANT_SERVER_NAME].some(
    (internal) => prefix === internal || prefix.startsWith(internal + '_') || internal.startsWith(prefix + '_'),
  );
}
export function grantsFor(db: DbExecutor, id: string) {
  const rows = db.select().from(grants).where(eq(grants.conversationId, id)).all();
  return new Map(rows.map((row) => [row.name, workspaceToolNamesSchema.parse(row.tools)]));
}
export function allowedByParent(db: DbExecutor, id: string) {
  const job = jobFor(db, id);
  if (!job) return undefined;
  return effectiveGrants(db, job.parentId);
}
export function effectiveGrants(db: DbExecutor, id: string): Map<string, string[]> {
  const owned = grantsFor(db, id);
  if (!owned.size) return owned;
  const allowed = allowedByParent(db, id);
  if (allowed)
    for (const [name, tools] of owned)
      owned.set(
        name,
        tools.filter((t) => allowed.get(name)?.includes(t)),
      );
  return owned;
}
export function externalToolRules(db: DbExecutor, id: string, role: DevelopmentRole) {
  if (role !== DevelopmentRole.Build) return [];
  return [...effectiveGrants(db, id)]
    .filter(([name]) => isExternal(name))
    .flatMap(([name, tools]) =>
      tools.map((t) => ({ permission: workspaceToolName(name, t), pattern: '*', action: 'allow' as const })),
    );
}
