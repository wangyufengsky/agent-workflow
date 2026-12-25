import { createHash } from 'node:crypto';
import {
  AppError,
  AssistantTurnStatus,
  DevelopmentRole,
  delegationCallSchema,
  ErrorCode,
  MCP_ASSISTANT_SERVER_NAME,
  MCP_SERVER_NAME,
  PermissionMode,
  workspaceToolNamesSchema,
} from '@aw/shared';
import { and, eq, inArray, isNull, type SQL, sql } from 'drizzle-orm';
import type { DbExecutor } from '../../core/db/database.ts';
import {
  assistantMcpGrantsTable as grants,
  assistantDelegationsTable as jobs,
} from './assistant.collaboration.table.ts';
import { developmentAgentsTable } from './assistant.development.table.ts';
import { assistantConversationsTable as chats, assistantTurnsTable as turns } from './assistant.table.ts';

const level = { [PermissionMode.Ask]: 0, [PermissionMode.Assisted]: 1, [PermissionMode.Full]: 2 };
export const withinMode = (current: PermissionMode, requested: PermissionMode) => level[requested] <= level[current];
export const denied = () =>
  new AppError(ErrorCode.AssistantDelegationScope, 'Delegation would exceed the selected workspace or role');
export const jobFor = (db: DbExecutor, id: string) => db.select().from(jobs).where(eq(jobs.childId, id)).get();

export function sessionCallKey(id: string, sessionId: string, callId: string) {
  return createHash('sha256')
    .update(JSON.stringify([id, sessionId, callId]))
    .digest('hex');
}

/** 按契约字段顺序核对实际委派参数。重试时所在的消息和检出快照可能已变化，不替换首次授权。 */
export function delegationFingerprint(input: Record<string, unknown>) {
  const { sourceSeq, delegationSource, ...payload } = delegationCallSchema.parse(input);
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export function reusedDelegationId() {
  return new AppError(ErrorCode.McpToolNotAllowed, 'This delegation call ID was already used with other arguments');
}

// 不能在已结束的中间委派处截断。子会话可以单独继续，再启动下一级。
function subtree(roots: SQL) {
  return sql`WITH RECURSIVE subtree(id) AS (
    ${roots}
    UNION
    SELECT child_id FROM ${jobs} JOIN subtree ON parent_id = subtree.id
  ) SELECT id FROM subtree`;
}

/** 保护仍在等待答复的工作区本身，也保护经过已结束中间节点的活动委派。 */
export function hasActiveDelegation(db: DbExecutor, workspaceId: string) {
  const tree = subtree(sql`SELECT id FROM ${chats} WHERE workspace_id = ${workspaceId}`);
  return (
    db
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(isNull(jobs.finishedAt), sql`${jobs.childId} IN (${tree})`))
      .get() !== undefined
  );
}

// 多会话同时修改时，取所有委派路径中最严格的限制；删除父会话时同样保留祖先的限制。
function ceiling(db: DbExecutor, ids: string[], build: boolean, mode: PermissionMode) {
  let layer = ids;
  while (layer.length) {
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
      .leftJoin(chats, eq(chats.id, jobs.parentId))
      .leftJoin(developmentAgentsTable, eq(chats.agentId, developmentAgentsTable.id))
      .where(inArray(jobs.childId, layer))
      .all();
    for (const parent of parents) {
      if (level[parent.mode] < level[mode]) mode = parent.mode;
      if (parent.parentMode !== null && level[parent.parentMode] < level[mode]) mode = parent.parentMode;
      build &&=
        parent.role === DevelopmentRole.Build &&
        (parent.parentRole ?? parent.parentAgent ?? parent.role) === DevelopmentRole.Build;
    }
    layer = [...new Set(parents.map((p) => p.parentId))];
  }
  return { build, mode };
}

export function preserveDelegationScope(
  db: DbExecutor,
  id: string,
  role: DevelopmentRole | undefined,
  mode: PermissionMode,
) {
  // 普通或仅选项目的会话也可以批准可写委派。已有委派自身的角色上限仍由行记录约束。
  const limit = ceiling(db, [id], role === undefined || role === DevelopmentRole.Build, mode);
  if (!limit.build)
    db.update(jobs)
      .set({ role: DevelopmentRole.Readonly })
      .where(and(eq(jobs.parentId, id), eq(jobs.role, DevelopmentRole.Build)))
      .run();
  const wider = Object.values(PermissionMode).filter((m) => level[m] > level[limit.mode]);
  if (wider.length)
    db.update(jobs)
      .set({ mode: limit.mode })
      .where(and(eq(jobs.parentId, id), inArray(jobs.mode, wider)))
      .run();
}

export function assertDelegationScope(
  db: DbExecutor,
  id: string | string[],
  role: DevelopmentRole | undefined,
  mode?: PermissionMode,
) {
  const ids = typeof id === 'string' ? [id] : id;
  // 同层委派一次读取。仅调整只读角色时，父级限制不会扩大。
  if (role === DevelopmentRole.Build || mode !== undefined) {
    const limit = ceiling(db, ids, true, PermissionMode.Full);
    if ((role === DevelopmentRole.Build && !limit.build) || (mode !== undefined && level[mode] > level[limit.mode]))
      throw denied();
  }
  const active = db
    .select({ role: jobs.role, mode: jobs.mode })
    .from(jobs)
    .where(and(inArray(jobs.parentId, ids), isNull(jobs.finishedAt)))
    .all();
  checkChildren(active, role, mode);
}

function checkChildren(
  children: { role: DevelopmentRole | null; mode: PermissionMode | null }[],
  role: DevelopmentRole | undefined,
  mode?: PermissionMode,
) {
  if (
    children.some(
      (child) =>
        (mode !== undefined && child.mode !== null && !withinMode(mode, child.mode)) ||
        (child.role === DevelopmentRole.Build && role !== DevelopmentRole.Build),
    )
  )
    throw denied();
}

/** 已送出的原生写权限不能事后收回。排队中的后代在出队时重验，运行中的先停止再收窄。 */
export function assertScopeChange(
  db: DbExecutor,
  id: string | string[],
  role: DevelopmentRole | undefined,
  mode?: PermissionMode,
) {
  assertDelegationScope(db, id, role, mode);
  if (role === DevelopmentRole.Build && (mode === undefined || mode === PermissionMode.Full)) return;
  const ids = typeof id === 'string' ? [id] : id;
  const descendants = subtree(sql`SELECT child_id FROM ${jobs} WHERE ${inArray(jobs.parentId, ids)}`);
  const running = db
    .select({
      role: sql<DevelopmentRole | null>`json_extract(${turns.developmentAgent}, '$.role')`,
      mode: turns.permissionMode,
    })
    .from(turns)
    .where(and(eq(turns.status, AssistantTurnStatus.Running), sql`${turns.conversationId} IN (${descendants})`))
    .all();
  checkChildren(running, role, mode);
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
