import {
  AppError,
  DEVELOPMENT_READ_TOOLS,
  type HostSelection,
  type HostToolDTO,
  HostSelectionKind as Kind,
  MCP_ASSISTANT_SERVER_NAME,
  MCP_SERVER_NAME,
  type PermissionRule,
  SKILL_PERMISSION,
  ExternalMcpStatus as Status,
  type WorkspaceToolsDTO,
} from '@aw/shared';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../../core/db/database.ts';
import { matchesTool, type OpencodeClient, parseModelRef, type WorkspaceIntegrations } from '../opencode/index.ts';
import { assistantHostSelectionsTable as selections } from './assistant.collaboration.table.ts';
import { isExternal, jobFor, toolName } from './assistant.collaboration-scope.ts';

export type Choice = Pick<HostSelection, 'kind' | 'name'>;
type Availability = Pick<HostToolDTO, 'available' | 'reason' | 'conflict'>;
const parameters = z.object({ properties: z.record(z.string(), z.unknown()) });
// OpenCode 1.19 的注册表也包括原生工具。不能用插件选择绕过角色对原生权限的约束。
const reserved = [
  ...DEVELOPMENT_READ_TOOLS,
  'invalid',
  'question',
  'bash',
  'edit',
  'write',
  'multiedit',
  'apply_patch',
  'patch',
  'task',
  'webfetch',
  'websearch',
  'codesearch',
  'skill',
  'batch',
  'lsp',
  'plan_enter',
  'plan_exit',
  'external_directory',
  'doom_loop',
  SKILL_PERMISSION,
  MCP_SERVER_NAME,
  MCP_ASSISTANT_SERVER_NAME,
];

export function choicesFor(db: Db, id: string) {
  return db
    .select({ kind: selections.kind, name: selections.name })
    .from(selections)
    .where(eq(selections.conversationId, id))
    .all();
}
export function removeChoice(db: Db, id: string, { kind, name }: Choice) {
  db.delete(selections)
    .where(and(eq(selections.conversationId, id), eq(selections.kind, kind), eq(selections.name, name)))
    .run();
}
export const chosen = (rows: Choice[], { kind, name }: Choice) =>
  rows.some((row) => row.kind === kind && row.name === name);

function parentChoices(db: Db, id: string, directory: string, scope: (id: string) => string) {
  // 同名动态服务和插件没有可跨目录比较的身份。子会话需自行选择，并同时拥有同目录的父级许可。
  const chain: Choice[][] = [];
  for (let job = jobFor(db, id); job; job = jobFor(db, job.parentId)) {
    try {
      if (scope(job.parentId) !== directory) return [[]];
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      return [[]];
    }
    chain.push(choicesFor(db, job.parentId));
  }
  return chain;
}

const wildcard = (name: string) => toolName(name) + '_*';
const collides = (a: string, b: string) =>
  matchesTool(wildcard(a), wildcard(b)) || matchesTool(wildcard(b), wildcard(a));
const pluginId = (name: string) =>
  name.length > 0 && !/[?*]/u.test(name) && isExternal(name) && !reserved.some((id) => matchesTool(id, name));

export function mcpSource(
  config: WorkspaceIntegrations | undefined,
  name: string,
  project?: Set<string>,
): WorkspaceToolsDTO['servers'][number]['source'] {
  if (!config) return 'opencode';
  if (!Object.hasOwn(config.mcp, name)) return 'runtime';
  if (config.globalNames.includes(name)) return 'global';
  if (config.globalFailed || config.controllableMcp?.includes(name)) return 'opencode';
  return project?.has(name) ? 'workspace' : 'opencode';
}

// 只把宿主规则中落在所选前缀的部分交给原生会话。例如 *_read 在 git_ 下匹配 git_read 与 git_*_read。
function scopedPermissions(choice: Choice, permission: string) {
  if (choice.kind === Kind.PluginTool) return matchesTool(permission, choice.name) ? [choice.name] : [];
  const prefix = toolName(choice.name) + '_';
  if (matchesTool(prefix + '*', permission)) return [prefix + permission.slice(prefix.length)];
  if (!/[?*]/.test(permission)) return [];
  const scoped = new Set<string>();
  for (let i = 1; i <= permission.length; i++) {
    if (!matchesTool(permission.slice(0, i), prefix)) continue;
    // 星号消耗了部分服务前缀后，仍可匹配后面的工具名。
    scoped.add(prefix + permission.slice(permission[i - 1] === '*' ? i - 1 : i));
  }
  return [...scoped];
}

function selectionRules(choice: Choice, config: WorkspaceIntegrations): PermissionRule[] {
  const permission = choice.kind === Kind.DynamicMcp ? wildcard(choice.name) : choice.name;
  const rules: PermissionRule[] = [{ permission, pattern: '*', action: 'ask' }];
  for (const rule of config.permissions ?? []) {
    for (const name of scopedPermissions(choice, rule.permission)) {
      if (name === permission && rule.pattern === '*') rules.length = 0;
      rules.push({ ...rule, permission: name });
    }
  }
  return rules.some((rule) => rule.action !== 'deny') ? rules : [];
}

export async function readHostCatalog(
  opencode: OpencodeClient,
  directory: string,
  model: string | null,
  includePlugins: boolean,
  sessionId?: string | null,
) {
  const failed: WorkspaceToolsDTO['failed'] = [];
  const [config, servers, ids] = await Promise.all([
    opencode.workspaceIntegrations(directory).catch(() => undefined),
    opencode.mcpStatus(directory).catch(() => undefined),
    opencode.nativeToolIds(directory).catch(() => undefined),
  ]);
  if (!config || config.globalFailed) failed.push('config');
  if (config?.languagesFailed) failed.push('languages');
  if (!servers) failed.push('mcp');
  async function loadPlugins() {
    // 查询与发送时都尊重自动选模。续聊沿用实际会话的模型，新会话才回退到目录默认值。
    const selectedModel =
      model ??
      (sessionId ? (await opencode.sessionPolicy({ sessionId, directory })).model : undefined) ??
      config?.model ??
      (await opencode.defaultToolModel(directory));
    return selectedModel ? opencode.nativeTools(directory, parseModelRef(selectedModel)) : [];
  }
  const definitions = includePlugins && ids?.some(pluginId) ? await loadPlugins().catch(() => undefined) : [];
  if (!ids || !definitions) failed.push('tools');
  return { config, servers, ids, definitions, failed };
}
export type HostCatalog = Awaited<ReturnType<typeof readHostCatalog>>;

export function hostAccess(
  db: Db,
  id: string,
  directory: string,
  scope: (id: string) => string,
  canEnable: boolean,
  catalog: HostCatalog,
  saved: Choice[],
) {
  const { config, servers, ids, definitions } = catalog;
  const parents = parentChoices(db, id, directory, scope);
  const connected = Object.keys(servers ?? {}).filter((name) => servers?.[name]?.status === Status.Connected);
  const plugins = ids?.filter(pluginId) ?? [];
  const details = new Map(definitions?.map((item) => [item.id, item]));
  function check(choice: Choice): Availability {
    const { kind, name } = choice;
    if (!canEnable) return { available: false, reason: 'role' };
    if (!parents.every((rows) => chosen(rows, choice))) return { available: false, reason: 'parent' };
    if (!config || !servers || !ids) return { available: false, reason: 'unavailable' };
    let conflict: string | undefined;
    if (kind === Kind.DynamicMcp) {
      if (!isExternal(name) || Object.hasOwn(config.mcp, name) || !Object.hasOwn(servers, name))
        return { available: false, reason: 'missing' };
      if (servers[name]?.status !== Status.Connected) return { available: false, reason: 'offline' };
      conflict =
        connected.find((other) => other !== name && collides(name, other)) ??
        [...reserved, ...ids].find((tool) => matchesTool(wildcard(name), tool));
    } else {
      if (!plugins.includes(name)) return { available: false, reason: 'missing' };
      if (!definitions) return { available: false, reason: 'unavailable' };
      if (!details.has(name)) return { available: false, reason: 'model' };
      conflict =
        connected.find((server) => matchesTool(wildcard(server), name)) ??
        ids.find((other) => name !== other && matchesTool(name, other));
    }
    if (conflict) return { available: false, reason: 'conflict', conflict };
    return selectionRules(choice, config).length ? { available: true } : { available: false, reason: 'denied' };
  }
  function tools(): HostToolDTO[] {
    const names = new Set([...plugins, ...saved.filter((s) => s.kind === Kind.PluginTool).map((s) => s.name)]);
    return [...names].map((name) => {
      const choice = { kind: Kind.PluginTool, name };
      const definition = details.get(name);
      const schema = parameters.safeParse(definition?.parameters);
      return {
        name,
        selected: chosen(saved, choice),
        ...check(choice),
        ...(definition && { description: definition.description }),
        ...(schema.success && { parameters: Object.keys(schema.data.properties) }),
      };
    });
  }
  return {
    check,
    tools,
    rules: (choice: Choice) => (config && check(choice).available ? selectionRules(choice, config) : []),
  };
}

export function displayFailure(error: string | undefined, config: WorkspaceIntegrations['mcp'][string] | undefined) {
  if (!error || !config || !('type' in config)) return undefined;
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
