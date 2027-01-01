import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { AppError, ExternalMcpStatus as Status, workspaceToolNamesSchema } from '@aw/shared';
import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from '../../core/db/database.ts';
import type { McpServerState, OpencodeClient, WorkspaceIntegrations } from '../opencode/index.ts';
import { assistantMcpGrantsTable as grants } from './assistant.collaboration.table.ts';
import { isExternal, jobFor } from './assistant.collaboration-scope.ts';

function entries(record: Record<string, unknown> = {}) {
  return Object.entries(record).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

// 清单缓存与持久授权共用目标身份。连接、登录状态和超时不改变目标，声明的凭据仅参与摘要。
export function targetSignature(directory: string, name: string, config: WorkspaceIntegrations) {
  const server = config.mcp[name];
  if (config.globalFailed || !server || !('type' in server) || server.enabled === false) return undefined;
  let target: unknown[];
  if (server.type === 'local') {
    // 服务可以有独立于仓库的 cwd。相同的路径名未必还是用户启用时的物理目录。
    const cwd = resolve(directory, server.cwd ?? '.');
    try {
      const physical = realpathSync(cwd);
      const info = statSync(physical, { bigint: true });
      if (!info.isDirectory()) return undefined;
      target = [cwd, physical, String(info.dev), String(info.ino), server.command, entries(server.environment)];
    } catch {
      // 已删除或暂时不可读的工作目录没有可核实的目标，其他服务仍可独立启用。
      return undefined;
    }
  } else target = [server.url, entries(server.headers), server.oauth === false ? false : entries(server.oauth)];
  return createHash('sha256')
    .update(JSON.stringify([name, config.globalNames.includes(name), server.type, ...target]))
    .digest('hex');
}

export function grantsFor(db: Db, id: string) {
  const rows = db.select().from(grants).where(eq(grants.conversationId, id)).all();
  return new Map(
    rows.map(({ name, tools, signature }) => [name, { tools: workspaceToolNamesSchema.parse(tools), signature }]),
  );
}

// 启用和升级都可能等待第三方清单。写入前再核实一次连接，不能给新目标存入刚才读取的清单。
export async function stillConnected(opencode: OpencodeClient, directory: string, name: string, signature: string) {
  const [config, servers] = await Promise.all([
    opencode.workspaceIntegrations(directory),
    opencode.mcpStatus(directory),
  ]);
  return servers[name]?.status === Status.Connected && targetSignature(directory, name, config) === signature;
}

type Saved = ReturnType<typeof grantsFor>;
type Access = { owned: Map<string, string[]>; needsReenable: Set<string>; current: () => boolean };
type Context = { directory: string; config: WorkspaceIntegrations; servers: Record<string, McpServerState> };
type VerifyList = (context: Context, name: string, tools: string[]) => Promise<boolean>;

export function createWorkspaceGrants(
  db: Db,
  opencode: OpencodeClient,
  scope: (id: string) => string,
  verifyList: VerifyList,
) {
  // 父级工作区可能已释放或失去信任。无法核实时只收回外部工具，子会话仍可继续其余工作。
  function directoryOf(id: string) {
    try {
      return scope(id);
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      return undefined;
    }
  }

  async function bindLegacy(
    id: string,
    name: string,
    tools: string[],
    signature: string,
    context: Context,
    current: () => boolean,
  ) {
    const { directory, servers } = context;
    if (servers[name]?.status !== Status.Connected || !current() || !(await verifyList(context, name, tools)))
      return false;
    if (!(await stillConnected(opencode, directory, name, signature))) return false;
    // 并发的面板或首轮可能先完成同一旧记录的绑定。只接受完全相同的授权，调用方仍会核实整条父链。
    if (!current()) return isDeepStrictEqual(grantsFor(db, id).get(name), { tools, signature });
    // 旧记录只能证明原始名称。保留原数组，用条件更新防止迟到的清单复活已撤销或被替换的授权。
    const bound = db
      .update(grants)
      .set({ signature })
      .where(
        and(eq(grants.conversationId, id), eq(grants.name, name), isNull(grants.signature), eq(grants.tools, tools)),
      )
      .returning({ signature: grants.signature })
      .get();
    return bound?.signature === signature;
  }

  async function verify(
    id: string,
    saved: Saved,
    context: Context,
    request?: { name: string; tools: string[]; signature: string },
    childTargets?: Map<string, string>,
  ): Promise<Access> {
    const { directory, config } = context;
    const owned = new Map<string, string[]>();
    const needsReenable = new Set<string>();
    const rows = request ? new Map([[request.name, request]]) : saved;
    const targets = new Map<string, string>();
    for (const [name, row] of rows) {
      if (!isExternal(name)) continue;
      const signature = targetSignature(directory, name, config);
      if (childTargets && (!signature || childTargets.get(name) !== signature)) continue;
      if (row.signature !== null && row.signature !== signature) needsReenable.add(name);
      else if (signature && row.tools.length) targets.set(name, signature);
    }
    const job = targets.size ? jobFor(db, id) : undefined;
    const parent = job ? await parentAccess(job.parentId, targets, context) : undefined;
    const current = () => {
      if (directoryOf(id) !== directory || (parent && !parent.current())) return false;
      const latest = grantsFor(db, id);
      for (const [name, signature] of targets) if (targetSignature(directory, name, config) !== signature) return false;
      // 当前操作仅涉及选中的服务，其他服务独立启用或停用不应使它失败。
      for (const name of childTargets?.keys() ?? rows.keys())
        if (!isDeepStrictEqual(saved.get(name), latest.get(name))) return false;
      return true;
    };
    for (const [name, signature] of targets) {
      const row = rows.get(name);
      if (!row) continue;
      const tools = parent ? row.tools.filter((t) => parent.owned.get(name)?.includes(t)) : row.tools;
      if (!tools.length) continue;
      if (row.signature === null) {
        if (tools.length !== row.tools.length || !(await bindLegacy(id, name, row.tools, signature, context, current)))
          continue;
        row.signature = signature;
      }
      owned.set(name, tools);
    }
    return { owned, needsReenable, current };
  }

  async function parentAccess(parentId: string, targets: Map<string, string>, child: Context): Promise<Access> {
    const none: Access = { owned: new Map(), needsReenable: new Set(), current: () => true };
    const saved = grantsFor(db, parentId);
    if (![...targets.keys()].some((name) => saved.has(name))) return none;
    const directory = directoryOf(parentId);
    if (!directory) return none;
    if (directory === child.directory) return verify(parentId, saved, child, undefined, targets);
    // 同名的项目配置可能指向另一条命令或另一个 cwd。不能拿子级目录的配置推断父级授权。
    const [config, servers] = await Promise.all([
      opencode.workspaceIntegrations(directory),
      opencode.mcpStatus(directory),
    ]);
    return verify(parentId, saved, { directory, config, servers }, undefined, targets);
  }
  return verify;
}
