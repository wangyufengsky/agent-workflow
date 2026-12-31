import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { SkillName } from '@aw/builtin';
import {
  AppError,
  DEFAULT_OPENCODE_CONNECTION,
  ErrorCode,
  isSupportedOpencodeVersion,
  MCP_ASSISTANT_SERVER_NAME,
  MCP_SERVER_NAME,
  OPENCODE_ASSISTANT_AGENT,
  OPENCODE_START_TIMEOUT_MS,
  type OpencodeConnectionInfo,
  OpencodeIssue,
  OpencodeMode,
  opencodeIssueSchema,
  opencodeToolName,
  RuntimeStatus,
} from '@aw/shared';
import { type Config, createOpencodeClient, type McpLocalConfig, type McpRemoteConfig } from '@opencode-ai/sdk/v2';
import { z } from 'zod';
import type { Logger } from '../../core/logger.ts';
import { DEFAULT_OPENCODE_SERVER_PASSWORD } from '../credentials/index.ts';
import type { OpencodePreferences } from '../settings/index.ts';
import { buildOpencodeConfig, type OpencodeConfigInput } from './opencode.config.ts';
import type { LocalPlugin } from './opencode.plugin.ts';
import { createRegistrationServer } from './opencode.registration.ts';

export type ExternalDeps = {
  preferences: OpencodePreferences;
  env: NodeJS.ProcessEnv;
  plugin: LocalPlugin;
  directory: string;
  prepare(version: string): Promise<{ input: OpencodeConfigInput; headers: Record<string, string> }>;
};
const health = z.object({ healthy: z.literal(true), version: z.string().regex(/^\d+\.\d+\.\d+$/) });
const refused = z.object({ cause: z.object({ code: z.literal('ECONNREFUSED') }) });
const incoming = z.object({
  payload: z.object({
    type: z.string(),
    properties: z.object({
      directory: z.string().optional(),
      sessionID: z.string().optional(),
      part: z.object({ sessionID: z.string() }).optional(),
      info: z.object({ id: z.string() }).optional(),
      id: z.string().optional(),
    }),
  }),
});

export type LocalTarget = {
  status: typeof RuntimeStatus.Stopped | typeof RuntimeStatus.VersionMismatch;
  external: true;
  path: string;
  version: string;
  issue?: OpencodeIssue;
  usedDefaultPassword?: true;
};

type Detection = {
  preferences: Pick<OpencodePreferences, 'get' | 'password' | 'rejectDefaultPassword'>;
  plugin: Pick<LocalPlugin, 'issue'>;
};
const endpoint = (port: number) => `http://127.0.0.1:${port}`;

function allowsDefault(settings: OpencodeConnectionInfo) {
  return (
    settings.allowDefaultPassword &&
    settings.mode !== OpencodeMode.Managed &&
    !settings.hasPassword &&
    settings.port === DEFAULT_OPENCODE_CONNECTION.port &&
    settings.username === DEFAULT_OPENCODE_CONNECTION.username
  );
}

function basicAuth(username: string, password: string) {
  return { Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}` };
}

function requiresBasic(response: Response) {
  return response.status === 401 && /^Basic(?:\s|$)/i.test(response.headers.get('www-authenticate') ?? '');
}

/** 明确连接失败时不另起第二个进程。只有默认地址无人监听时，自动模式才回到原启动路径。 */
export async function detectLocal(deps: Detection, transport: typeof fetch): Promise<LocalTarget | undefined> {
  const settings = deps.preferences.get();
  if (settings.mode === OpencodeMode.Managed) return;
  const path = endpoint(settings.port);
  const base = { status: RuntimeStatus.Stopped, external: true, path, version: '' } as const;
  let usedDefaultPassword = false;
  try {
    const headers = await serverHeaders(settings, deps.preferences);
    const signal = AbortSignal.timeout(3000);
    const check = (headers: Record<string, string>) =>
      transport(`${path}/global/health`, { headers, redirect: 'error', signal });
    let response = await check(headers);
    // 免密服务不接收预设。等待质询期间可能已修改设置，两次请求共用超时。
    if (allowsDefault(settings) && requiresBasic(response)) {
      await response.body?.cancel();
      if (!allowsDefault(deps.preferences.get())) return { ...base, issue: OpencodeIssue.Disconnected };
      usedDefaultPassword = true;
      response = await check(basicAuth(settings.username, DEFAULT_OPENCODE_SERVER_PASSWORD));
    }
    if (!response.ok) {
      await response.body?.cancel();
      const denied = response.status === 401 || response.status === 403;
      if (denied && usedDefaultPassword) deps.preferences.rejectDefaultPassword();
      return { ...base, issue: denied ? OpencodeIssue.Unauthorized : OpencodeIssue.InvalidServer };
    }
    const { version } = health.parse(await response.json());
    if (!isSupportedOpencodeVersion(version)) return { ...base, version, status: RuntimeStatus.VersionMismatch };
    const issue = deps.plugin.issue();
    return { ...base, version, ...(issue && { issue }), ...(usedDefaultPassword && { usedDefaultPassword: true }) };
  } catch (error) {
    if (error instanceof AppError) return { ...base, issue: OpencodeIssue.Credentials };
    if (!refused.safeParse(error).success) return { ...base, issue: OpencodeIssue.InvalidServer };
    if (
      settings.mode === OpencodeMode.Auto &&
      settings.port === DEFAULT_OPENCODE_CONNECTION.port &&
      !usedDefaultPassword &&
      !settings.hasPassword
    )
      return;
    return { ...base, issue: OpencodeIssue.Offline };
  }
}

async function serverHeaders(
  { username }: OpencodeConnectionInfo,
  preferences: Detection['preferences'],
): Promise<Record<string, string>> {
  const password = await preferences.password();
  return password === undefined ? {} : basicAuth(username, password);
}

export function connectionIssue(error: unknown): OpencodeIssue {
  if (error instanceof AppError) {
    if (
      [ErrorCode.CredentialLocked, ErrorCode.CredentialUnavailable, ErrorCode.CredentialLost].some(
        (code) => code === error.code,
      )
    )
      return OpencodeIssue.Credentials;
    const result = z.object({ issue: opencodeIssueSchema }).safeParse(error.details);
    if (result.success) return result.data.issue;
  }
  return OpencodeIssue.Integration;
}

function unavailable(issue: OpencodeIssue): never {
  throw new AppError(ErrorCode.OpencodeRequestFailed, 'OpenCode bridge unavailable', {
    operation: 'bridge.prepare',
    issue,
  });
}

/** 共享服务只由宿主控制。这里持有本次连接登记过的目录、工具和会话，退出时仅释放这些资源。 */
export async function attachLocal(
  deps: ExternalDeps,
  url: string,
  version: string,
  usedDefaultPassword: boolean,
  transport: typeof fetch,
  log: Logger,
) {
  const { plugin, preferences } = deps;
  const settings = preferences.get();
  if (settings.mode === OpencodeMode.Managed || endpoint(settings.port) !== url)
    unavailable(OpencodeIssue.Disconnected);
  const auth =
    usedDefaultPassword && allowsDefault(settings)
      ? basicAuth(settings.username, DEFAULT_OPENCODE_SERVER_PASSWORD)
      : await serverHeaders(settings, preferences);
  const { input, headers } = await deps.prepare(version);
  const revision = plugin.revision();
  if (!revision) unavailable(OpencodeIssue.PluginInstall);
  const directory = join(deps.directory, revision.slice(0, 16));
  // OpenCode 的动态 MCP 断开后仍显示 disabled，状态本身不能证明是 AW 登记的。
  // 只记目标摘要和目录实例标识，不保存目录、工具配置或令牌。
  const receiptsFile = join(directory, 'registrations.json');
  const receipts = existsSync(receiptsFile)
    ? z.record(z.string(), z.string()).parse(JSON.parse(await readFile(receiptsFile, 'utf8')))
    : {};
  const receipt = (dir: string, name: string) =>
    createHash('sha256')
      .update(JSON.stringify(['released', url, dir, name]))
      .digest('hex');
  const client = createOpencodeClient({
    baseUrl: url,
    headers: auth,
    redirect: 'error',
    throwOnError: true,
    fetch: transport,
  });
  const events = new AbortController();
  const sessions = new Map<string, string>();
  const busy = new Set<string>();
  const terminals = new Map<string, string>();
  type Registration = ReturnType<Awaited<ReturnType<typeof createRegistrationServer>>['create']> & { instance: string };
  type Entries = Map<string, Registration>;
  const registrations = new Map<string, Entries>();
  const pending = new Map<string, Promise<void>>();
  const builtins = [MCP_SERVER_NAME, MCP_ASSISTANT_SERVER_NAME];
  const expected = buildOpencodeConfig(input);
  const mcp: Record<string, McpLocalConfig | McpRemoteConfig> = expected.mcp;
  for (const config of Object.values(mcp)) {
    if (config.type === 'local')
      config.environment = { ...config.environment, OPENCODE_CONFIG_CONTENT: '', OPENCODE_SERVER_PASSWORD: '' };
  }
  const owns = (id: string, dir: string) => sessions.get(id) === resolve(dir);

  const prefixes = Object.keys(mcp).map((name) => `${opencodeToolName(name)}_`);
  function conflicts(name: string) {
    const prefix = `${opencodeToolName(name)}_`;
    return prefixes.some((aw) => aw.startsWith(prefix) || prefix.startsWith(aw));
  }

  function verify(config: Config) {
    const overlaps = (names: string[], existing: unknown) =>
      existing && typeof existing === 'object' && names.some((name) => Object.hasOwn(existing, name));
    if (Object.keys(config.mcp ?? {}).some(conflicts)) unavailable(OpencodeIssue.Conflict);
    const agent = config.agent?.[OPENCODE_ASSISTANT_AGENT];
    if (!agent?.options?.awProfile) {
      // 插件遇到冲突会原样保留宿主配置。区分同名项和安装前已缓存的目录，避免提示用户反复重启。
      const permission = config.permission;
      if (
        overlaps(Object.keys(expected.agent), config.agent) ||
        overlaps(Object.keys(expected.command), config.command) ||
        overlaps(
          prefixes.map((prefix) => `${prefix}*`),
          permission,
        ) ||
        (typeof permission === 'object' && overlaps(Object.values(SkillName), permission.skill))
      )
        unavailable(OpencodeIssue.Conflict);
      unavailable(OpencodeIssue.PluginMissing);
    }
    if (agent.options.awProfile !== revision) unavailable(OpencodeIssue.PluginMissing);
    const instance = agent.options.awInstance;
    if (typeof instance !== 'string' || instance.length === 0) unavailable(OpencodeIssue.PluginMissing);
    return instance;
  }

  type Options = { signal: AbortSignal; throwOnError: true };
  async function add(dir: string, name: string, registered: Entries, instance: string, options: Options) {
    const config = mcp[name];
    if (!config) unavailable(OpencodeIssue.Conflict);
    const channel = registrar.create(config, dir);
    delete receipts[receipt(dir, name)];
    try {
      await client.mcp.add({ directory: dir, name, config: channel.target }, options);
      registered.set(name, { ...channel, instance });
    } catch (error) {
      await channel.close();
      throw error;
    }
  }

  // 回执只在原客户端应答、且确实完成释放后产生。曾经登记过同一个名字不能作为断开依据。
  async function release(dir: string, name: string, registered: Entries, instance: string, options: Options) {
    const channel = registered.get(name);
    if (!channel || channel.instance !== instance || !(await channel.confirm(options.signal))) return false;
    await client.mcp.disconnect({ directory: dir, name }, options);
    registered.delete(name);
    receipts[receipt(dir, name)] = instance;
    await channel.close();
    return true;
  }

  function activeOptions(): Options {
    return {
      throwOnError: true,
      signal: AbortSignal.any([events.signal, AbortSignal.timeout(OPENCODE_START_TIMEOUT_MS)]),
    };
  }

  async function register(dir: string) {
    const options = activeOptions();
    const instance = verify((await client.config.get({ directory: dir }, options)).data);
    const { data: existing } = await client.mcp.status({ directory: dir }, options);
    if (Object.keys(existing).some((name) => !Object.hasOwn(mcp, name) && conflicts(name)))
      unavailable(OpencodeIssue.Conflict);
    const registered = registrations.get(dir) ?? new Map<string, Registration>();
    for (const name of Object.keys(mcp)) {
      const channel = registered.get(name);
      if (!existing[name] || (channel?.instance === instance && channel.connected())) continue;
      if (existing[name].status !== 'disabled' || receipts[receipt(dir, name)] !== instance)
        unavailable(OpencodeIssue.Conflict);
    }
    registrations.set(dir, registered);
    for (const name of Object.keys(mcp)) {
      if (registered.has(name) && existing[name]?.status === 'connected') continue;
      await add(dir, name, registered, instance, options);
    }
    const { data: result } = await client.mcp.status({ directory: dir }, options);
    if (!builtins.every((name) => result[name]?.status === 'connected')) unavailable(OpencodeIssue.Integration);
  }

  function conflict(name: string) {
    return new AppError(ErrorCode.AssistantWorkspaceToolUnavailable, 'MCP registration no longer belongs to AW', {
      name,
      issue: OpencodeIssue.Conflict,
    });
  }

  async function targets(directory: string) {
    const dir = resolve(directory);
    const registered = registrations.get(dir);
    if (!registered) unavailable(OpencodeIssue.Disconnected);
    // 用户在 AW 中主动停用后，其他客户端也可能接手同名服务。一旦观察到接手就作废旧回执。
    const status =
      registered.size < Object.keys(mcp).length
        ? (await client.mcp.status({ directory: dir }, activeOptions())).data
        : undefined;
    return Object.fromEntries(
      Object.entries(mcp).filter(([name]) => {
        const channel = registered.get(name);
        if (channel) return !channel.detached();
        const key = receipt(dir, name);
        if (status?.[name]?.status !== 'disabled') delete receipts[key];
        return Object.hasOwn(receipts, key);
      }),
    );
  }

  async function control(directory: string, name: string, connect: boolean) {
    const dir = resolve(directory);
    const options = activeOptions();
    const registered = registrations.get(dir);
    if (!registered || !Object.hasOwn(mcp, name)) throw conflict(name);
    const instance = verify((await client.config.get({ directory: dir }, options)).data);
    if (!connect) {
      if (!(await release(dir, name, registered, instance, options))) throw conflict(name);
      return;
    }
    const current = registered.get(name);
    if (current) {
      if (current.instance === instance && (await current.confirm(options.signal))) return;
      throw conflict(name);
    }
    const status = (await client.mcp.status({ directory: dir }, options)).data[name];
    if (status?.status !== 'disabled' || receipts[receipt(dir, name)] !== instance) {
      delete receipts[receipt(dir, name)];
      throw conflict(name);
    }
    await add(dir, name, registered, instance, options);
  }

  async function prepare(dir: string, id?: string) {
    events.signal.throwIfAborted();
    const key = resolve(dir);
    let ready = pending.get(key);
    if (!ready) {
      ready = register(key).catch((error: unknown) => {
        if (pending.get(key) === ready) pending.delete(key);
        throw error;
      });
      pending.set(key, ready);
    }
    await ready;
    events.signal.throwIfAborted();
    if (id) {
      // 目录已初始化不代表同名工具仍是当初的连接。转交模型前再次检查，不把授权沿用到替代服务。
      const owned = await targets(key);
      for (const name of Object.keys(mcp)) if (!Object.hasOwn(owned, name)) throw conflict(name);
      events.signal.throwIfAborted();
      sessions.set(id, key);
      busy.add(id);
    }
  }

  /** 不把其他终端、会话的正文、授权或错误交给 AW 的事件消费者。 */
  function accepts(raw: unknown) {
    const parsed = incoming.safeParse(raw);
    if (!parsed.success) return false;
    const { type, properties } = parsed.data.payload;
    if (type === 'server.instance.disposed' && properties.directory) {
      // 宿主自行重载目录后原来的动态 MCP 已不存在。下次访问按新配置重新校验。
      const key = resolve(properties.directory);
      pending.delete(key);
      for (const registration of registrations.get(key)?.values() ?? [])
        void registration.close().catch(() => log.warn('could not close OpenCode MCP transport'));
      registrations.delete(key);
      return false;
    }
    if (type === 'pty.exited' && properties.id) return terminals.delete(properties.id);
    const id = properties.sessionID ?? properties.part?.sessionID ?? properties.info?.id;
    if (!id || !sessions.has(id)) return false;
    if (type === 'session.idle' || type === 'session.deleted') busy.delete(id);
    if (type === 'session.deleted') sessions.delete(id);
    return true;
  }

  // 只验证 AW 的私有目录。宿主可能已经缓存了它自己的工作目录，不对任何实例调用 dispose。
  await mkdir(directory, { recursive: true, mode: 0o700 });
  verify(
    (
      await client.config.get(
        { directory },
        { throwOnError: true, signal: AbortSignal.timeout(OPENCODE_START_TIMEOUT_MS) },
      )
    ).data,
  );
  const closePipe = await plugin.connect(settings.port, input, headers, owns);
  const registrar = await createRegistrationServer(log, deps.env).catch(async (error: unknown) => {
    await closePipe();
    throw error;
  });
  async function close(disconnected = false) {
    events.abort();
    await Promise.allSettled(pending.values());
    const options = { signal: AbortSignal.timeout(3000), throwOnError: true } as const;
    const work: Promise<unknown>[] = [];
    if (!disconnected) {
      for (const [sessionID, directory] of sessions) {
        if (busy.has(sessionID)) work.push(client.session.abort({ sessionID, directory }, options));
      }
      for (const [ptyID, directory] of terminals) work.push(client.pty.remove({ ptyID, directory }, options));
    }
    // 事件流结束时 HTTP 可能仍可用，也可能已换成另一个目录实例。只释放原实例的登记。
    for (const [directory, names] of registrations) {
      if (!names.size) continue;
      const instance = client.config.get({ directory }, options).then(({ data }) => verify(data));
      for (const name of names.keys()) {
        work.push(
          instance.then(async (current) => {
            if (!(await release(directory, name, names, current, options)))
              log.warn('left unverified OpenCode MCP registration untouched');
          }),
        );
      }
    }
    const results = await Promise.allSettled(work);
    if (results.some((r) => r.status === 'rejected')) log.warn('some OpenCode resources were already unavailable');
    if (registrations.size) {
      try {
        const temp = `${receiptsFile}.${randomUUID()}`;
        await writeFile(temp, JSON.stringify(receipts), { flag: 'wx', mode: 0o600 });
        await rename(temp, receiptsFile);
      } catch {
        log.warn('could not save OpenCode MCP registrations');
      }
    }
    await Promise.all([registrar.close(), closePipe()]);
  }
  return {
    client,
    events,
    close,
    accepts,
    prepare,
    control,
    targets,
    auth,
    directory,
    terminals,
    offline: input.offline,
  };
}
export type LocalConnection = Awaited<ReturnType<typeof attachLocal>>;
