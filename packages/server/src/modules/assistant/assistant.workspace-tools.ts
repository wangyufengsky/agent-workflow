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
import type { WorkspaceIntegrations } from '../opencode/index.ts';
import { assistantMcpGrantsTable as grants } from './assistant.collaboration.table.ts';
import { allowedByParent, denied, effectiveGrants, isExternal, toolName } from './assistant.collaboration-scope.ts';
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
export function workspaceToolOperations(
  deps: Pick<AssistantServiceDeps, 'db' | 'unit' | 'clock' | 'opencode' | 'skills' | 'settings'>,
  assistant: AssistantService,
) {
  const { opencode, db, unit } = deps;
  const cache = new Map<string, { tools?: string[]; error?: string }>();
  const key = (directory: string, name: string) => JSON.stringify([directory, name]);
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
            tools: cached?.tools ?? active,
            enabled: Boolean(canEnable && active?.length),
            allowed: canEnable ? active : [],
            error: displayFailure(state.error, config.mcp[name]) ?? cached?.error,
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
        const server = config.mcp[name];
        if (!server) throw unavailable();
        if (action === 'inspect' || action === 'enable') {
          if ((await opencode.mcpStatus(directory))[name]?.status !== Status.Connected) throw unavailable();
          if (action === 'inspect' || !cache.get(item)?.tools) {
            try {
              cache.set(item, { tools: await inspect(directory, server, deps.skills.scriptEnv()) });
            } catch {
              cache.set(item, {
                error: 'Cannot read the tool list. Check the external server configuration or authentication.',
              });
              return list(id);
            }
          }
          if (action === 'enable') {
            const allowed = allowedByParent(db, id);
            const tools = cache.get(item)?.tools?.filter((t) => !allowed || allowed.get(name)?.includes(t));
            if (assistant.get(id).agent?.role !== DevelopmentRole.Build || !tools?.length) throw denied();
            const normalized = tools.map((t) => toolName(name) + '_' + toolName(t));
            if (
              new Set(normalized).size !== normalized.length ||
              Object.keys(config.mcp).some(
                (other) => other !== name && normalized.some((t) => t.startsWith(toolName(other) + '_')),
              )
            )
              throw unavailable();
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
