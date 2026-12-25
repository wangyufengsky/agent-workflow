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
import { allowedByParent, denied, effectiveGrants, isExternal } from './assistant.collaboration-scope.ts';
import { diagnostics, languagesOf } from './assistant.diagnostics.ts';
import type { AssistantService, AssistantServiceDeps } from './assistant.service.ts';
import { createWorkspaceMcpCatalog, workspaceToolUnavailable } from './assistant.workspace-mcp.ts';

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
  const catalog = createWorkspaceMcpCatalog(db, opencode, () => deps.skills.scriptEnv());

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
      const { blocked } = await catalog.resolveTools(directory, owned, config, servers);
      return {
        directory,
        shared,
        canEnable,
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
        if (!isExternal(name)) throw workspaceToolUnavailable();
        if (action === 'disable') {
          unit.transact(() =>
            db
              .delete(grants)
              .where(and(eq(grants.conversationId, id), eq(grants.name, name)))
              .run(),
          );
        } else {
          const config = await opencode.workspaceIntegrations(directory);
          if (!config.mcp[name]) throw workspaceToolUnavailable();
          if (action === 'inspect' || action === 'enable') {
            const servers = await opencode.mcpStatus(directory);
            if (servers[name]?.status !== Status.Connected) throw workspaceToolUnavailable();
            if (action === 'inspect') catalog.invalidate(directory, name);
            const names = await catalog.names(directory, name, config);
            if (action === 'enable') {
              const allowed = allowedByParent(db, id);
              const tools = names.filter((t) => !allowed || allowed.get(name)?.includes(t));
              if (assistant.get(id).agent?.role !== DevelopmentRole.Build || !tools.length) throw denied();
              const { blocked } = await catalog.resolveTools(directory, new Map([[name, tools]]), config, servers);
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
  return { rules: catalog.rules, externalToolBytes: catalog.externalToolBytes, operations };
}
