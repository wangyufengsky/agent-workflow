import { resolve } from 'node:path';
import {
  AppError,
  changeWorkspaceMcpOp,
  DevelopmentRole,
  ErrorCode,
  ExternalMcpStatus as Status,
  type WorkspaceToolsDTO,
  workspaceDiagnosticsOp,
  workspaceToolsOp,
} from '@aw/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { and, eq } from 'drizzle-orm';
import { implement } from '../../core/operations/operations.ts';
import { toolEnvironment } from '../../core/tool-environment.ts';
import type { McpServerState, WorkspaceIntegrations } from '../opencode/index.ts';
import { assistantMcpGrantsTable as grants } from './assistant.collaboration.table.ts';
import {
  allowedByParent,
  denied,
  effectiveGrants,
  isExternal,
  toolName,
  workspaceToolName,
} from './assistant.collaboration-scope.ts';
import { diagnostics, languagesOf } from './assistant.diagnostics.ts';
import type { AssistantService, AssistantServiceDeps } from './assistant.service.ts';

const unavailable = () =>
  new AppError(ErrorCode.AssistantWorkspaceToolUnavailable, 'The selected workspace tool is unavailable');
// SDK tool.list 只含原生工具。按用户要求读取一次 tools/list，临时客户端不执行工具，模型仍通过原生连接调用。
async function inspect(directory: string, config: WorkspaceIntegrations['mcp'][string], env: NodeJS.ProcessEnv) {
  if (!('type' in config)) throw unavailable();
  const client = new Client({ name: 'agent-workflow-workspace', version: '1.0.0' });
  function local(command: string[], cwd?: string, environment?: Record<string, string>) {
    const [file, ...args] = command;
    if (!file) throw unavailable();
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
    const names: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor ? { cursor } : {}, options);
      names.push(...page.tools.map((t) => t.name));
      cursor = page.nextCursor;
    } while (cursor);
    return names;
  } finally {
    await client.close();
  }
}

function displayFailure(error: string | undefined, config: WorkspaceIntegrations['mcp'][string] | undefined) {
  if (!error || !config || !('type' in config)) return error;
  const sensitive =
    config.type === 'remote'
      ? [config.url, ...Object.values(config.headers ?? {})]
      : [...config.command.slice(1), ...Object.values(config.environment ?? {})];
  return sensitive.filter(Boolean).reduce((message, value) => message.replaceAll(value, '[redacted]'), error);
}
export function createWorkspaceTools(
  deps: Pick<AssistantServiceDeps, 'db' | 'unit' | 'clock' | 'opencode' | 'skills' | 'settings'>,
) {
  const { opencode, db, unit } = deps;
  const cache = new Map<string, string[]>();
  const key = (directory: string, name: string) => JSON.stringify([directory, name]);
  async function toolList(directory: string, name: string, config: WorkspaceIntegrations) {
    const item = key(directory, name);
    const cached = cache.get(item);
    if (cached) return cached;
    const server = config.mcp[name];
    if (!server) throw unavailable();
    try {
      const tools = await inspect(directory, server, deps.skills.scriptEnv());
      cache.set(item, tools);
      return tools;
    } catch {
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
    const candidates = new Map<string, { name: string; raw: string }[]>();
    const unavailableLists = new Set<string>();
    for (const [name, state] of Object.entries(servers)) {
      if (state.status !== Status.Connected || !isExternal(name)) continue;
      const prefix = toolName(name) + '_';
      if (!granted.some((g) => g.tool.startsWith(prefix))) continue;
      try {
        for (const raw of await toolList(directory, name, config)) {
          const tool = workspaceToolName(name, raw);
          const matches = candidates.get(tool) ?? [];
          matches.push({ name, raw });
          candidates.set(tool, matches);
        }
      } catch (error) {
        // 清单失败只暂停该前缀下无法确认归属的工具，其他服务及本轮对话仍可用。
        if (!(error instanceof AppError) || error.code !== ErrorCode.AssistantWorkspaceToolUnavailable) throw error;
        unavailableLists.add(name);
      }
    }
    const rules = [];
    for (const { name, raw, tool } of granted) {
      const missing = [...unavailableLists].find((other) => tool.startsWith(toolName(other) + '_'));
      const matches = candidates.get(tool) ?? [];
      const conflict = matches.find((candidate) => candidate.name !== name || candidate.raw !== raw);
      const other = missing ?? conflict?.name;
      if (other !== undefined) {
        const issues = blocked.get(name) ?? [];
        issues.push({ tool, other, reason: missing === undefined ? 'conflict' : 'list' });
        blocked.set(name, issues);
      } else if (matches.length) {
        rules.push({ permission: tool, pattern: '*', action: 'allow' as const });
      }
    }
    return { rules, blocked };
  }
  async function rules(directory: string, id: string, role: DevelopmentRole) {
    if (role !== DevelopmentRole.Build) return [];
    const owned = effectiveGrants(db, id);
    if (!owned.size) return [];
    const [config, servers] = await Promise.all([
      opencode.workspaceIntegrations(directory),
      opencode.mcpStatus(directory),
    ]);
    return (await resolveTools(directory, owned, config, servers)).rules;
  }

  function operations(assistant: AssistantService) {
    function scope(id: string) {
      assistant.workspaceOf(id);
      return assistant.runDirectory(id);
    }
    async function list(id: string): Promise<WorkspaceToolsDTO> {
      const directory = scope(id);
      const [config, servers] = await Promise.all([
        opencode.workspaceIntegrations(directory),
        opencode.mcpStatus(directory),
      ]);
      const shared = assistant
        .list()
        .filter((c) => c.id !== id && c.workspace?.directory === directory)
        .map(({ id, title }) => ({ id, title }));
      const owned = effectiveGrants(db, id);
      const canEnable = assistant.get(id).agent?.role === DevelopmentRole.Build;
      const { blocked } = await resolveTools(directory, owned, config, servers);
      return {
        directory,
        shared,
        canEnable,
        languages: languagesOf(directory, config),
        servers: Object.entries(servers)
          .filter(([name]) => isExternal(name))
          .map(([name, state]) => {
            const active = owned.get(name);
            const cached = cache.get(key(directory, name));
            return {
              name,
              status: state.status,
              source: config.globalNames.includes(name) ? 'global' : 'workspace',
              tools: cached ?? active,
              enabled: Boolean(canEnable && active?.length),
              allowed: canEnable ? active : [],
              blocked: blocked.get(name),
              error: displayFailure(state.error, config.mcp[name]),
            };
          }),
      };
    }
    return [
      implement(workspaceToolsOp, ({ id }) => list(id)),
      implement(changeWorkspaceMcpOp, async ({ id, name, action }) => {
        const directory = scope(id);
        if (!isExternal(name)) throw unavailable();
        const item = key(directory, name);
        if (action === 'disable') {
          unit.transact(() =>
            db
              .delete(grants)
              .where(and(eq(grants.conversationId, id), eq(grants.name, name)))
              .run(),
          );
        } else {
          const config = await opencode.workspaceIntegrations(directory);
          if (!config.mcp[name]) throw unavailable();
          if (action === 'inspect' || action === 'enable') {
            const servers = await opencode.mcpStatus(directory);
            if (servers[name]?.status !== Status.Connected) throw unavailable();
            if (action === 'inspect') cache.delete(item);
            const names = await toolList(directory, name, config);
            if (action === 'enable') {
              const allowed = allowedByParent(db, id);
              const tools = names.filter((t) => !allowed || allowed.get(name)?.includes(t));
              if (assistant.get(id).agent?.role !== DevelopmentRole.Build || !tools.length) throw denied();
              const { blocked } = await resolveTools(directory, new Map([[name, tools]]), config, servers);
              const problem = blocked.get(name)?.[0];
              if (problem?.reason === 'list')
                throw new AppError(ErrorCode.AssistantWorkspaceToolUnavailable, 'Failed to inspect the MCP tool list', {
                  name: problem.other,
                  reason: problem.reason,
                });
              if (problem)
                throw new AppError(ErrorCode.AssistantWorkspaceToolUnavailable, 'MCP tool ownership unresolved', {
                  name,
                  ...problem,
                });
              unit.transact(() =>
                db
                  .insert(grants)
                  .values({ conversationId: id, name, tools })
                  .onConflictDoUpdate({ target: [grants.conversationId, grants.name], set: { tools } })
                  .run(),
              );
            }
          } else {
            cache.delete(item);
            if (action !== 'connect') await opencode.setMcpConnection(directory, name, false);
            if (action !== 'disconnect') await opencode.setMcpConnection(directory, name, true);
          }
        }
        return list(id);
      }),
      implement(workspaceDiagnosticsOp, async ({ id, paths }) => {
        const directory = scope(id);
        const config = await opencode.workspaceIntegrations(directory);
        return diagnostics(
          { directory, env: deps.skills.scriptEnv(), clock: deps.clock, offline: deps.settings.get('network.offline') },
          config,
          paths,
        );
      }),
    ];
  }
  return { rules, operations };
}
