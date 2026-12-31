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
import { and, eq } from 'drizzle-orm';
import { implement } from '../../core/operations/operations.ts';
import type { WorkspaceIntegrations } from '../opencode/index.ts';
import { assistantMcpGrantsTable as grants } from './assistant.collaboration.table.ts';
import { assertDelegationScope, denied, isExternal } from './assistant.collaboration-scope.ts';
import { diagnostics, languagesOf } from './assistant.diagnostics.ts';
import type { AssistantService, AssistantServiceDeps } from './assistant.service.ts';
import { grantsFor, stillConnected, targetSignature } from './assistant.workspace-grants.ts';
import { createWorkspaceMcpCatalog, workspaceToolUnavailable } from './assistant.workspace-mcp.ts';

function displayFailure(error: string | undefined, config: WorkspaceIntegrations['mcp'][string] | undefined) {
  if (!error || !config || !('type' in config)) return error;
  const sensitive =
    config.type === 'remote'
      ? [
          config.url,
          ...Object.values(config.headers ?? {}),
          config.oauth === false ? '' : (config.oauth?.clientSecret ?? ''),
        ]
      : [...config.command.slice(1), ...Object.values(config.environment ?? {})];
  return sensitive.filter(Boolean).reduce((message, value) => message.replaceAll(value, '[redacted]'), error);
}
export function createWorkspaceTools(
  deps: Pick<AssistantServiceDeps, 'db' | 'unit' | 'clock' | 'opencode' | 'skills' | 'settings'>,
  scope: (id: string) => string,
) {
  const { opencode, db, unit } = deps;
  const catalog = createWorkspaceMcpCatalog(db, opencode, () => deps.skills.scriptEnv(), scope);
  const pending = new Map<string, symbol>();

  function operations(assistant: AssistantService) {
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
      const canEnable = assistant.get(id).agent?.role === DevelopmentRole.Build;
      const saved = grantsFor(db, id);
      const unavailableGrants = [...saved.keys()].filter((name) => isExternal(name) && !Object.hasOwn(servers, name));
      const { owned, needsReenable, current } = await catalog.verify(id, canEnable ? saved : new Map(), {
        directory,
        config,
        servers,
      });
      if (owned.size && !current()) throw workspaceToolUnavailable();
      const { blocked } = await catalog.resolveTools(directory, owned, config, servers);
      if (!current()) throw workspaceToolUnavailable();
      return {
        directory,
        shared,
        canEnable,
        ...(unavailableGrants.length && { unavailableGrants }),
        languages: languagesOf(directory, config),
        servers: Object.entries(servers)
          .filter(([name]) => isExternal(name))
          .map(([name, state]) => {
            const active = owned.get(name);
            const cached = catalog.cachedNames(directory, name, config);
            return {
              name,
              status: state.status,
              source: config.globalNames.includes(name) ? 'global' : 'workspace',
              ...(config.controllableMcp &&
                !config.controllableMcp.includes(name) && { hostControlled: true as const }),
              tools: cached ?? active,
              ...(saved.has(name) && { hasGrant: true }),
              enabled: Boolean(canEnable && active?.length),
              allowed: canEnable ? (active ?? []) : [],
              ...(needsReenable.has(name) && { needsReenable: true }),
              blocked: blocked.get(name),
              error: displayFailure(state.error, config.mcp[name]),
            };
          }),
      };
    }
    async function enable(id: string, name: string, directory: string, key: string) {
      if (assistant.get(id).agent?.role !== DevelopmentRole.Build) throw denied();
      assertDelegationScope(db, id, DevelopmentRole.Build);
      // 从第一次异步读取前起排序。停用或新的启用可立即替代旧请求，慢清单不能改写用户的最新选择。
      const token = Symbol();
      pending.set(key, token);
      try {
        const [config, servers] = await Promise.all([
          opencode.workspaceIntegrations(directory),
          opencode.mcpStatus(directory),
        ]);
        const signature = targetSignature(directory, name, config);
        if (
          !signature ||
          servers[name]?.status !== Status.Connected ||
          pending.get(key) !== token ||
          scope(id) !== directory
        )
          throw workspaceToolUnavailable();
        const names = await catalog.names(directory, name, config);
        const access = await catalog.verify(
          id,
          grantsFor(db, id),
          { directory, config, servers },
          { name, tools: names, signature },
        );
        const tools = access.owned.get(name);
        if (access.needsReenable.has(name) || pending.get(key) !== token) throw workspaceToolUnavailable();
        if (!tools?.length) throw denied();
        const { blocked, rules } = await catalog.resolveTools(directory, new Map([[name, tools]]), config, servers);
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
        if (
          rules.length !== tools.length ||
          !(await stillConnected(opencode, directory, name, signature)) ||
          pending.get(key) !== token ||
          !access.current()
        )
          throw workspaceToolUnavailable();
        if (assistant.get(id).agent?.role !== DevelopmentRole.Build) throw denied();
        assertDelegationScope(db, id, DevelopmentRole.Build);
        unit.transact(() =>
          db
            .insert(grants)
            .values({ conversationId: id, name, tools, signature })
            .onConflictDoUpdate({ target: [grants.conversationId, grants.name], set: { tools, signature } })
            .run(),
        );
      } finally {
        if (pending.get(key) === token) pending.delete(key);
      }
    }
    return [
      implement(workspaceToolsOp, ({ id }) => list(id)),
      implement(changeWorkspaceMcpOp, async ({ id, name, action }) => {
        const directory = scope(id);
        if (!isExternal(name)) throw workspaceToolUnavailable();
        const key = JSON.stringify([id, name]);
        if (action === 'disable') {
          pending.delete(key);
          unit.transact(() =>
            db
              .delete(grants)
              .where(and(eq(grants.conversationId, id), eq(grants.name, name)))
              .run(),
          );
        } else if (action === 'enable') {
          await enable(id, name, directory, key);
        } else {
          const config = await opencode.workspaceIntegrations(directory);
          // 复用时，已被替换的同名服务不再投影 AW 配置。让原连接核验并明确报告归属冲突。
          if (!config.mcp[name] && (!config.controllableMcp || action === 'inspect')) throw workspaceToolUnavailable();
          if (action === 'inspect') {
            const servers = await opencode.mcpStatus(directory);
            if (servers[name]?.status !== Status.Connected) throw workspaceToolUnavailable();
            catalog.invalidate(directory, name);
            await catalog.names(directory, name, config);
          } else {
            catalog.invalidate(directory, name);
            if (action !== 'connect') await opencode.setMcpConnection(directory, name, false);
            if (action !== 'disconnect') await opencode.setMcpConnection(directory, name, true);
          }
        }
        if (action === 'enable' || action === 'disable') catalog.grantChanged(id, name);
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
  return { rules: catalog.rules, externalTools: catalog.externalTools, operations };
}
