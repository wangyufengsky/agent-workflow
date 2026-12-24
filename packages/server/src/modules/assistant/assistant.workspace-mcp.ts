import { resolve } from 'node:path';
import { AppError, DevelopmentRole, ErrorCode, ExternalMcpStatus as Status } from '@aw/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { Db } from '../../core/db/database.ts';
import { toolEnvironment } from '../../core/tool-environment.ts';
import {
  type McpServerState,
  type OpencodeClient,
  OpencodeEventType,
  type WorkspaceIntegrations,
} from '../opencode/index.ts';
import { effectiveGrants, isExternal, toolName, workspaceToolName } from './assistant.collaboration-scope.ts';

type Definition = { raw: string; bytes: number };
// 57 U6。只缓存原始名和字节数，不在权限快照中保留外部描述、参数或凭据。
function definition(server: string, tool: Tool): Definition {
  const { name, description, inputSchema } = tool;
  const parameters = { ...inputSchema, properties: inputSchema.properties ?? {}, additionalProperties: false };
  const wire = { type: 'function', function: { name: workspaceToolName(server, name), description, parameters } };
  return { raw: name, bytes: Buffer.byteLength(JSON.stringify(wire)) };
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
  function local(command: string[], cwd?: string, environment?: Record<string, string>) {
    const [file, ...args] = command;
    if (!file) throw workspaceToolUnavailable();
    const values: Record<string, string> = {};
    for (const [k, v] of Object.entries(toolEnvironment({ ...env, ...environment })))
      if (v !== undefined) values[k] = v;
    return new StdioClientTransport({
      command: file,
      args,
      cwd: resolve(directory, cwd ?? '.'),
      env: values,
      stderr: 'ignore',
    });
  }
  // 只需协议收发接口，HTTP 传输的可选 sessionId 与 SDK 通用接口的声明不同。
  const transport: Omit<Transport, 'sessionId'> =
    config.type === 'remote'
      ? new StreamableHTTPClientTransport(new URL(config.url), {
          requestInit: config.headers ? { headers: config.headers } : {},
        })
      : local(config.command, config.cwd, config.environment);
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
type Snapshot = { directory: string; servers: string[]; bytes?: number };

export function createWorkspaceMcpCatalog(db: Db, opencode: OpencodeClient, scriptEnv: () => NodeJS.ProcessEnv) {
  const cache = new Map<string, Definition[] | Promise<Definition[]>>();
  const snapshots = new Map<string, Snapshot>();
  const key = (directory: string, name: string) => JSON.stringify([directory, name]);
  opencode.subscribe((event) => {
    if (event.type !== OpencodeEventType.RuntimeLost) return;
    snapshots.clear();
    cache.clear();
  });

  function invalidate(directory: string, name: string) {
    cache.delete(key(directory, name));
    // 重新检查也可能改变共享前缀的归属。下轮权限解析前不复用该目录旧估值。
    for (const [id, snapshot] of snapshots) if (snapshot.directory === directory) snapshots.delete(id);
  }
  function grantChanged(id: string, name: string) {
    // 子会话与父级取交集。保守作废同一服务的估值，不影响任何连接或授权。
    for (const [owner, snapshot] of snapshots)
      if (owner === id || snapshot.servers.includes(name)) snapshots.delete(owner);
  }
  function externalToolBytes(directory: string, id: string, role: DevelopmentRole | undefined) {
    if (role === undefined) return undefined;
    if (role !== DevelopmentRole.Build) return 0;
    const snapshot = snapshots.get(id);
    return snapshot?.directory === directory ? snapshot.bytes : undefined;
  }
  async function toolList(directory: string, name: string, config: WorkspaceIntegrations) {
    const item = key(directory, name);
    let request = cache.get(item);
    if (Array.isArray(request)) return request;
    const server = config.mcp[name];
    if (!server) throw workspaceToolUnavailable();
    try {
      // 同目录的权限解析与清单检查可同时发生。共享在途请求，重连后旧响应不能覆盖新清单。
      if (!request) {
        request = inspect(name, directory, server, scriptEnv());
        cache.set(item, request);
      }
      const tools = await request;
      if (cache.get(item) === request) cache.set(item, tools);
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
  // 原生权限只有拼合后的名称。授权仍按原始服务、工具保存，每一轮按目录内的实际连接重新解析。
  async function resolveTools(
    directory: string,
    owned: Map<string, string[]>,
    config: WorkspaceIntegrations,
    servers: Record<string, McpServerState>,
  ) {
    const granted = [...owned]
      .filter(([name]) => isExternal(name) && servers[name]?.status === Status.Connected)
      .flatMap(([name, tools]) => tools.map((raw) => ({ name, raw, tool: workspaceToolName(name, raw) })));
    const blocked = new Map<string, { tool: string; other: string; reason: 'list' | 'conflict' }[]>();
    const candidates = new Map<string, { name: string; raw: string; bytes: number }[]>();
    const unavailableLists = new Set<string>();
    for (const [name, state] of Object.entries(servers)) {
      if (state.status !== Status.Connected || !isExternal(name)) continue;
      const prefix = `${toolName(name)}_`;
      if (!granted.some((g) => g.tool.startsWith(prefix))) continue;
      try {
        for (const { raw, bytes } of await toolList(directory, name, config)) {
          const tool = workspaceToolName(name, raw);
          const matches = candidates.get(tool) ?? [];
          matches.push({ name, raw, bytes });
          candidates.set(tool, matches);
        }
      } catch (error) {
        // 清单失败只暂停该前缀下无法确认归属的工具，其他服务及本轮对话仍可用。
        if (!(error instanceof AppError) || error.code !== ErrorCode.AssistantWorkspaceToolUnavailable) throw error;
        unavailableLists.add(name);
      }
    }
    const rules = [];
    const visible = new Map<string, number>();
    for (const { name, raw, tool } of granted) {
      const missing = [...unavailableLists].find((other) => tool.startsWith(`${toolName(other)}_`));
      const matches = candidates.get(tool) ?? [];
      const conflict = matches.find((candidate) => candidate.name !== name || candidate.raw !== raw);
      const other = missing ?? conflict?.name;
      if (other !== undefined) {
        const issues = blocked.get(name) ?? [];
        issues.push({ tool, other, reason: missing === undefined ? 'conflict' : 'list' });
        blocked.set(name, issues);
      } else if (matches[0]) {
        visible.set(tool, matches[0].bytes);
        rules.push({ permission: tool, pattern: '*', action: 'allow' as const });
      }
    }
    // 一对方括号，定义间各一个逗号。没有外部定义时不计空数组。
    let bytes = visible.size ? 1 + visible.size : 0;
    for (const size of visible.values()) bytes += size;
    return { rules, blocked, bytes };
  }

  // 预算只读取本轮已经解析的授权结果，不额外连接外部服务，也不再次调用 tools/list。
  async function rules(directory: string, id: string, role: DevelopmentRole) {
    snapshots.delete(id);
    if (role !== DevelopmentRole.Build) return [];
    const owned = effectiveGrants(db, id);
    // 先登记本次解析。中途撤权或切换目录会移除条目，迟到响应只写它自己的对象。
    const snapshot: Snapshot = { directory, servers: [...owned.keys()] };
    snapshots.set(id, snapshot);
    const oldest = snapshots.keys().next().value;
    if (snapshots.size > MAX_SNAPSHOTS && oldest !== undefined) snapshots.delete(oldest);
    if (!owned.size) {
      snapshot.bytes = 0;
      return [];
    }
    const [config, servers] = await Promise.all([
      opencode.workspaceIntegrations(directory),
      opencode.mcpStatus(directory),
    ]);
    const result = await resolveTools(directory, owned, config, servers);
    snapshot.bytes = result.bytes;
    return result.rules;
  }
  return {
    externalToolBytes,
    rules,
    resolveTools,
    invalidate,
    grantChanged,
    cachedNames(directory: string, name: string) {
      const tools = cache.get(key(directory, name));
      return Array.isArray(tools) ? tools.map((t) => t.raw) : undefined;
    },
    names: async (directory: string, name: string, config: WorkspaceIntegrations) =>
      (await toolList(directory, name, config)).map((t) => t.raw),
  };
}
