import {
  AppError,
  DevelopmentRole,
  ErrorCode,
  HostSelectionKind as Kind,
  type PermissionRule,
  ExternalMcpStatus as Status,
} from '@aw/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { Db } from '../../core/db/database.ts';
import { measureDefinition } from '../../core/tool-definition.ts';
import {
  createMcpTransport,
  type McpServerState,
  matchesTool,
  type OpencodeClient,
  OpencodeEventType,
  toolKey,
  type WorkspaceIntegrations,
} from '../opencode/index.ts';
import { delegationDescendants, isExternal, toolName, workspaceToolName } from './assistant.collaboration-scope.ts';
import { type Choice, choicesFor, chosen, hostAccess, readHostCatalog } from './assistant.host-tools.ts';
import { createWorkspaceGrants, grantsFor, targetSignature } from './assistant.workspace-grants.ts';

type Definition = { raw: string; bytes: number; digest: string };
type Listing = { signature: string; definitions: Definition[] | Promise<Definition[]> };
// 权限快照只保留原始名、字节数和内容摘要，不保留外部描述、参数或凭据。
function definition(server: string, tool: Tool): Definition {
  const { name, description, inputSchema } = tool;
  const parameters = { ...inputSchema, properties: inputSchema.properties ?? {}, additionalProperties: false };
  const wire = { type: 'function', function: { name: workspaceToolName(server, name), description, parameters } };
  return { raw: name, ...measureDefinition(wire) };
}

export const workspaceToolUnavailable = () =>
  new AppError(ErrorCode.AssistantWorkspaceToolUnavailable, 'The selected workspace tool is unavailable');
// SDK tool.list 只含原生工具。按用户要求读取一次 tools/list，临时客户端不执行工具，模型仍通过原生连接调用。
async function inspect(
  serverName: string,
  directory: string,
  config: WorkspaceIntegrations['mcp'][string],
  env: NodeJS.ProcessEnv,
) {
  if (!('type' in config)) throw workspaceToolUnavailable();
  const client = new Client({ name: 'agent-workflow-workspace', version: '1.0.0' });
  // 只需协议收发接口，HTTP 传输的可选 sessionId 与 SDK 通用接口的声明不同。
  const transport: Omit<Transport, 'sessionId'> = createMcpTransport(config, directory, env);
  try {
    const options = config.timeout === undefined ? {} : { timeout: config.timeout };
    await client.connect(transport, options);
    const definitions: Definition[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor ? { cursor } : {}, options);
      for (const tool of page.tools) definitions.push(definition(serverName, tool));
      cursor = page.nextCursor;
    } while (cursor);
    return definitions;
  } finally {
    await client.close();
  }
}

// 同上下文回执，超出缓存窗口的会话按未计量处理。
const MAX_SNAPSHOTS = 64;
type Snapshot = {
  directory: string;
  servers: string[];
  measure?: { externalToolBytes: number; externalToolDigests: string[] };
  connectionsChanged?: boolean;
};
type Visibility = Map<string, { signature: string; raw: string }>;
export type WorkspacePermissions = {
  rules: PermissionRule[];
  refresh?: () => Promise<WorkspacePermissions>;
  assertCurrent?: () => void;
};

export function createWorkspaceMcpCatalog(
  db: Db,
  opencode: OpencodeClient,
  scriptEnv: () => NodeJS.ProcessEnv,
  scope: (id: string) => string,
) {
  const cache = new Map<string, Listing>();
  const snapshots = new Map<string, Snapshot>();
  const key = (directory: string, name: string) => JSON.stringify([directory, name]);
  opencode.subscribe((event) => {
    if (event.type !== OpencodeEventType.RuntimeLost) return;
    snapshots.clear();
    cache.clear();
  });

  function invalidate(directory: string, name: string, current?: Snapshot) {
    cache.delete(key(directory, name));
    // 重新检查也可能改变共享前缀的归属。下轮权限解析前不复用该目录旧估值。
    for (const [id, snapshot] of snapshots)
      if (snapshot !== current && snapshot.directory === directory) {
        snapshot.connectionsChanged = true;
        snapshots.delete(id);
      }
  }
  function grantChanged(id: string, name: string) {
    snapshots.delete(id);
    if (!snapshots.size) return;
    const affected = delegationDescendants(db, id);
    for (const owner of affected) if (snapshots.get(owner)?.servers.includes(name)) snapshots.delete(owner);
  }
  function externalTools(directory: string, id: string, role: DevelopmentRole | undefined) {
    if (role === undefined) return undefined;
    if (role !== DevelopmentRole.Build) return { externalToolBytes: 0, externalToolDigests: [] };
    const snapshot = snapshots.get(id);
    return snapshot?.directory === directory ? snapshot.measure : undefined;
  }
  // 同名连接可以更改 cwd、命令或地址。只保存配置摘要，凭据不进入缓存和工作台。
  function listing(directory: string, name: string, config: WorkspaceIntegrations, current?: Snapshot) {
    const item = key(directory, name);
    const server = config.mcp[name];
    const signature = targetSignature(directory, name, config);
    const found = cache.get(item);
    if (found && found.signature !== signature) invalidate(directory, name, current);
    return { item, server, signature, cached: cache.get(item) };
  }
  async function toolList(directory: string, name: string, config: WorkspaceIntegrations, current?: Snapshot) {
    const { item, server, signature, cached } = listing(directory, name, config, current);
    if (!server || !signature) throw workspaceToolUnavailable();
    let request = cached;
    try {
      // 同目录的权限解析与清单检查可同时发生。共享在途请求，重连后旧响应不能覆盖新清单。
      if (!request) {
        request = { signature, definitions: inspect(name, directory, server, scriptEnv()) };
        cache.set(item, request);
      }
      const tools = await request.definitions;
      if (cache.get(item) !== request) throw workspaceToolUnavailable();
      request.definitions = tools;
      return tools;
    } catch {
      if (cache.get(item) === request) cache.delete(item);
      // 第三方错误可能含认证信息、参数及完整地址，使用服务名和失败阶段定位。
      throw new AppError(ErrorCode.AssistantWorkspaceToolUnavailable, 'Failed to inspect the MCP tool list', {
        name,
        reason: 'list',
      });
    }
  }
  async function candidatesFor(
    directory: string,
    granted: { tool: string }[],
    config: WorkspaceIntegrations,
    servers: Record<string, McpServerState>,
    current?: Snapshot,
  ) {
    const candidates = new Map<string, (Definition & { name: string })[]>();
    const unavailableLists = new Set<string>();
    const inspected = new Map<string, Definition[]>();
    for (const [name, state] of Object.entries(servers)) {
      if (state.status !== Status.Connected || !isExternal(name)) continue;
      const prefix = `${toolName(name)}_`;
      if (!granted.some((g) => matchesTool(prefix + '*', g.tool))) continue;
      try {
        inspected.set(name, await toolList(directory, name, config, current));
      } catch (error) {
        // 清单失败只暂停该前缀下无法确认归属的工具，其他服务及本轮对话仍可用。
        if (!(error instanceof AppError) || error.code !== ErrorCode.AssistantWorkspaceToolUnavailable) throw error;
        unavailableLists.add(name);
      }
    }
    // 另一个共享前缀的清单可能耗时较长，期间已更换的清单也要排除。
    for (const [name, tools] of inspected) {
      if (cache.get(key(directory, name))?.definitions !== tools) {
        unavailableLists.add(name);
        continue;
      }
      for (const entry of tools) {
        const tool = workspaceToolName(name, entry.raw);
        const matches = candidates.get(toolKey(tool)) ?? [];
        matches.push({ name, ...entry });
        candidates.set(toolKey(tool), matches);
      }
    }
    return { candidates, unavailableLists };
  }

  // 原生权限只有拼合后的名称。授权仍按原始服务、工具保存，每一轮按目录内的实际连接重新解析。
  async function resolveTools(
    directory: string,
    owned: Map<string, string[]>,
    config: WorkspaceIntegrations,
    servers: Record<string, McpServerState>,
    current?: Snapshot,
    nativeIds?: string[],
  ) {
    const granted = [...owned]
      .filter(([name]) => isExternal(name) && servers[name]?.status === Status.Connected)
      .flatMap(([name, tools]) => tools.map((raw) => ({ name, raw, tool: workspaceToolName(name, raw) })));
    const blocked = new Map<string, { tool: string; other: string; reason: 'list' | 'conflict' }[]>();
    const { candidates, unavailableLists } = await candidatesFor(directory, granted, config, servers, current);
    const ids = nativeIds ?? (granted.length ? await opencode.nativeToolIds(directory).catch(() => []) : []);
    const rules = [];
    const visible = new Map<string, Definition>();
    for (const { name, raw, tool } of granted) {
      const missing = [...unavailableLists].find((other) => matchesTool(toolName(other) + '_*', tool));
      const matches = candidates.get(toolKey(tool)) ?? [];
      const conflict = matches.find((candidate) => candidate.name !== name || candidate.raw !== raw);
      const other = missing ?? conflict?.name ?? ids.find((id) => matchesTool(tool, id));
      if (other !== undefined) {
        const issues = blocked.get(name) ?? [];
        issues.push({ tool, other, reason: missing === undefined ? 'conflict' : 'list' });
        blocked.set(name, issues);
      } else if (matches[0]) {
        visible.set(tool, matches[0]);
        rules.push({ permission: tool, pattern: '*', action: 'allow' as const });
      }
    }
    // 一对方括号，定义间各一个逗号。没有外部定义时不计空数组。
    let externalToolBytes = visible.size ? 1 + visible.size : 0;
    const externalToolDigests = [];
    for (const entry of visible.values()) {
      externalToolBytes += entry.bytes;
      externalToolDigests.push(entry.digest);
    }
    return { rules, blocked, measure: { externalToolBytes, externalToolDigests: externalToolDigests.sort() } };
  }

  const verify = createWorkspaceGrants(db, opencode, scope, async ({ directory, config, servers }, name, tools) => {
    const result = await resolveTools(directory, new Map([[name, tools]]), config, servers);
    return result.rules.length === tools.length;
  });

  // 预算只读取本轮已经解析的授权结果，不额外连接外部服务，也不再次调用 tools/list。
  async function rules(
    directory: string,
    id: string,
    role: DevelopmentRole,
    model: string | null = null,
    initial?: Choice[],
    previous?: Visibility,
  ): Promise<WorkspacePermissions> {
    snapshots.delete(id);
    if (role !== DevelopmentRole.Build) return { rules: [] };
    const saved = grantsFor(db, id);
    const choices = choicesFor(db, id).filter((row) => !initial || chosen(initial, row));
    // 先登记本次解析。中途撤权或切换目录会移除条目，迟到响应只写它自己的对象。
    const snapshot: Snapshot = { directory, servers: [...saved.keys(), ...choices.map((c) => c.name)] };
    snapshots.set(id, snapshot);
    const oldest = snapshots.keys().next().value;
    if (snapshots.size > MAX_SNAPSHOTS && oldest !== undefined) snapshots.delete(oldest);
    if (!saved.size && !choices.length) {
      snapshot.measure = { externalToolBytes: 0, externalToolDigests: [] };
      return { rules: [] };
    }
    const catalog = await readHostCatalog(
      opencode,
      directory,
      model,
      choices.some((row) => row.kind === Kind.PluginTool),
    );
    const { config, servers, ids } = catalog;
    if (!config || !servers) return { rules: [] };
    const { owned, current } = await verify(id, saved, { directory, config, servers });
    if (!current()) return { rules: [] };
    // 权限从创建原生会话到真正提交之间只收窄。原始工具和目标同时匹配，防止同名替换。
    const sources: Visibility = new Map();
    for (const [name, tools] of owned) {
      const signature = saved.get(name)?.signature;
      const keep = tools.filter((raw) => {
        if (!signature) return false;
        const tool = workspaceToolName(name, raw);
        const prior = previous?.get(tool);
        if (previous && (prior?.signature !== signature || prior.raw !== raw)) return false;
        sources.set(tool, { signature, raw });
        return true;
      });
      owned.set(name, keep);
    }
    const result = await resolveTools(directory, owned, config, servers, snapshot, ids ?? []);
    if (!current()) return { rules: [] };
    const allowed = new Set(result.rules.map((rule) => rule.permission));
    for (const tool of sources.keys()) if (!allowed.has(tool)) sources.delete(tool);
    const access = hostAccess(db, id, directory, scope, true, catalog, choices);
    const permitted: PermissionRule[] = result.rules;
    let unknown = false;
    for (const choice of choices) {
      const additions = access.rules(choice);
      const key = JSON.stringify([choice.kind, choice.name]);
      const signature = JSON.stringify(additions);
      if (!additions.length || (previous && previous.get(key)?.signature !== signature)) continue;
      sources.set(key, { signature, raw: choice.name });
      permitted.push(...additions);
      if (choice.kind === Kind.DynamicMcp) unknown = true;
    }
    // 若首次查清单期间发生连接切换，按新连接再核一次。反复变化时不下发不确定的工具。
    if (snapshot.connectionsChanged)
      return previous ? { rules: [] } : rules(directory, id, role, model, initial, sources);
    if (snapshots.get(id) !== snapshot) return { rules: [] };
    if (!unknown) snapshot.measure = result.measure;
    return {
      rules: permitted,
      ...(sources.size > 0 && {
        refresh: () => rules(directory, id, role, model, initial, sources),
        assertCurrent() {
          // 复核检出仍需异步读取 Git。其间撤权或配置失效，旧规则不能用于发送。
          if (snapshots.get(id) !== snapshot || !current()) throw workspaceToolUnavailable();
        },
      }),
    };
  }
  return {
    externalTools,
    rules,
    verify,
    resolveTools,
    invalidate,
    grantChanged,
    cachedNames(directory: string, name: string, config: WorkspaceIntegrations) {
      const tools = listing(directory, name, config).cached?.definitions;
      return Array.isArray(tools) ? tools.map((t) => t.raw) : undefined;
    },
    names: async (directory: string, name: string, config: WorkspaceIntegrations) =>
      (await toolList(directory, name, config)).map((t) => t.raw),
  };
}
