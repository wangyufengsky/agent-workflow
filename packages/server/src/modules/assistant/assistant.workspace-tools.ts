import {
  AppError,
  changeHostSelectionOp,
  changeWorkspaceMcpOp,
  DevelopmentRole,
  ErrorCode,
  type HostSelection,
  HostSelectionKind as Kind,
  ExternalMcpStatus as Status,
  type WorkspaceToolsDTO,
  workspaceDiagnosticsOp,
  workspaceToolsOp,
} from '@aw/shared';
import { and, eq } from 'drizzle-orm';
import { implement } from '../../core/operations/operations.ts';
import {
  assistantMcpGrantsTable as grants,
  assistantHostSelectionsTable as selections,
} from './assistant.collaboration.table.ts';
import { assertDelegationScope, denied, isExternal } from './assistant.collaboration-scope.ts';
import { diagnostics, languagesOf } from './assistant.diagnostics.ts';
import {
  choicesFor,
  chosen,
  displayFailure,
  hostAccess,
  mcpSource,
  readHostCatalog,
  removeChoice,
} from './assistant.host-tools.ts';
import { projectMcpNames } from './assistant.project-config.ts';
import type { AssistantService, AssistantServiceDeps } from './assistant.service.ts';
import { grantsFor, stillConnected, targetSignature } from './assistant.workspace-grants.ts';
import { createWorkspaceMcpCatalog, workspaceToolUnavailable } from './assistant.workspace-mcp.ts';

export function createWorkspaceTools(
  deps: Pick<AssistantServiceDeps, 'db' | 'unit' | 'clock' | 'opencode' | 'skills' | 'settings'>,
  scope: (id: string) => string,
) {
  const { opencode, db, unit } = deps;
  const catalog = createWorkspaceMcpCatalog(db, opencode, () => deps.skills.scriptEnv(), scope);
  const pending = new Map<string, symbol>();

  function operations(assistant: AssistantService) {
    function modelOf(id: string) {
      const chat = assistant.get(id);
      return chat.modelPreference?.model ?? chat.agent?.modelPreference?.model ?? deps.settings.get('ai.defaultModel');
    }
    async function list(id: string): Promise<WorkspaceToolsDTO> {
      const directory = scope(id);
      const host = await readHostCatalog(opencode, directory, modelOf(id), true, assistant.contextSource(id).sessionId);
      const { config, failed } = host;
      const servers = host.servers ?? {};
      const project = projectMcpNames(directory, config?.mcp);
      const shared = assistant
        .list()
        .filter((c) => c.id !== id && c.workspace?.directory === directory)
        .map(({ id, title }) => ({ id, title }));
      const canEnable = assistant.get(id).agent?.role === DevelopmentRole.Build;
      const saved = grantsFor(db, id);
      const choices = choicesFor(db, id);
      const access = hostAccess(db, id, directory, scope, canEnable, host, choices);
      const unavailableGrants = [...saved.keys()].filter((name) => isExternal(name) && !Object.hasOwn(servers, name));
      const names = new Set(Object.keys(servers).filter(isExternal));
      for (const row of choices) if (row.kind === Kind.DynamicMcp) names.add(row.name);
      const staticConfig = config && !config.globalFailed && host.servers ? config : undefined;
      const verified =
        staticConfig &&
        (await catalog.verify(id, canEnable ? saved : new Map(), { directory, config: staticConfig, servers }));
      const resolved =
        staticConfig &&
        verified &&
        (await catalog.resolveTools(directory, verified.owned, staticConfig, servers, undefined, host.ids ?? []));
      if (scope(id) !== directory || (verified && !verified.current())) throw workspaceToolUnavailable();
      return {
        directory,
        shared,
        canEnable,
        failed,
        hostTools: access.tools(),
        ...(unavailableGrants.length && { unavailableGrants }),
        languages: config ? languagesOf(directory, config) : [],
        servers: [...names].map((name): WorkspaceToolsDTO['servers'][number] => {
          const state = servers[name];
          const status = state?.status ?? Status.Disabled;
          const source = state ? mcpSource(config, name, project) : 'opencode';
          const dynamic = { kind: Kind.DynamicMcp, name };
          const wasDynamic = chosen(choices, dynamic);
          const wasStatic = saved.has(name);
          if (source === 'runtime' || (wasDynamic && (!config || !state))) {
            const availability = access.check(dynamic);
            return {
              name,
              status,
              source,
              hostControlled: true,
              dynamic: true,
              selected: wasDynamic,
              enabled: wasDynamic && availability.available,
              ...availability,
              ...(wasStatic && { previousKind: 'static', needsReenable: true }),
            };
          }
          const active = verified?.owned.get(name);
          const cached = staticConfig && catalog.cachedNames(directory, name, staticConfig);
          const blocked = resolved?.blocked.get(name);
          const available =
            !!staticConfig &&
            canEnable &&
            status === Status.Connected &&
            !!staticConfig.mcp[name] &&
            'type' in staticConfig.mcp[name] &&
            staticConfig.mcp[name].enabled !== false;
          return {
            name,
            status,
            source,
            ...((!staticConfig || (staticConfig.controllableMcp && !staticConfig.controllableMcp.includes(name))) && {
              hostControlled: true as const,
            }),
            tools: cached ?? active,
            ...(wasStatic && { hasGrant: true }),
            selected: wasStatic,
            enabled: !!active?.length && available && (blocked?.length ?? 0) < active.length,
            available,
            allowed: canEnable ? (active ?? []) : [],
            ...(wasDynamic && { previousKind: 'dynamicMcp' }),
            ...((verified?.needsReenable.has(name) || wasDynamic) && { needsReenable: true }),
            blocked,
            error: displayFailure(state?.error, config?.mcp[name]),
          };
        }),
      };
    }
    function deleteStatic(id: string, name: string) {
      db.delete(grants)
        .where(and(eq(grants.conversationId, id), eq(grants.name, name)))
        .run();
    }
    async function changeHost(input: HostSelection) {
      const { id, kind, name, enabled } = input;
      const directory = scope(id);
      const key = JSON.stringify(kind === Kind.DynamicMcp ? [id, name] : [id, kind, name]);
      const token = Symbol();
      pending.set(key, token);
      try {
        if (enabled) {
          const model = modelOf(id);
          const host = await readHostCatalog(
            opencode,
            directory,
            model,
            kind === Kind.PluginTool,
            assistant.contextSource(id).sessionId,
          );
          if (scope(id) !== directory || modelOf(id) !== model || pending.get(key) !== token)
            throw workspaceToolUnavailable();
          if (assistant.get(id).agent?.role !== DevelopmentRole.Build) throw denied();
          assertDelegationScope(db, id, DevelopmentRole.Build);
          const access = hostAccess(db, id, directory, scope, true, host, choicesFor(db, id));
          if (!access.check(input).available) throw workspaceToolUnavailable();
        }
        unit.transact(() => {
          if (!enabled) return removeChoice(db, id, input);
          if (kind === Kind.DynamicMcp) deleteStatic(id, name);
          db.insert(selections).values({ conversationId: id, kind, name }).onConflictDoNothing().run();
        });
        catalog.grantChanged(id, name);
      } finally {
        if (pending.get(key) === token) pending.delete(key);
      }
      return list(id);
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
          config.globalFailed ||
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
        unit.transact(() => {
          removeChoice(db, id, { kind: Kind.DynamicMcp, name });
          db.insert(grants)
            .values({ conversationId: id, name, tools, signature })
            .onConflictDoUpdate({ target: [grants.conversationId, grants.name], set: { tools, signature } })
            .run();
        });
      } finally {
        if (pending.get(key) === token) pending.delete(key);
      }
    }
    return [
      implement(changeHostSelectionOp, changeHost),
      implement(workspaceToolsOp, ({ id }) => list(id)),
      implement(changeWorkspaceMcpOp, async ({ id, name, action }) => {
        const directory = scope(id);
        if (!isExternal(name)) throw workspaceToolUnavailable();
        const key = JSON.stringify([id, name]);
        if (action === 'disable') {
          pending.delete(key);
          unit.transact(() => deleteStatic(id, name));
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
