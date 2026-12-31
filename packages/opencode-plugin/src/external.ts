import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { dirname, isAbsolute } from 'node:path';
import type { Config, Hooks, PluginInput, PluginModule } from '@opencode-ai/plugin';

// 安装器把固定的应用入口写入插件，工作目录和服务端都不能指定要执行的命令。
declare const AW_DESKTOP: { executable: string; args: string[] } | null;
const manifest = new URL('../agent-workflow/profile.json', import.meta.url);
const active = new URL('../agent-workflow/active.json', import.meta.url);
let followed = false;

type Profile = {
  owner: string;
  port: number;
  autoLaunch: boolean;
  agent: NonNullable<Config['agent']>;
  command: NonNullable<Config['command']>;
  skills: { paths: string[] };
  servers: string[];
  skillNames: string[];
};
type Live = { owner: string; pid: number; port: number; pipe?: string; filesRoot?: string };
type WindowPolicy = Config & { compaction?: { auto?: boolean; prune?: boolean; tail_turns?: number } };
type Binding = { file: string; options: Record<string, unknown> };

// 插件在 OpenCode 内单独运行，没有 AW 的依赖。卸载、更新中或文件不完整都不能阻塞宿主启动。
function read(file: URL) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

function readProfile(): Profile | undefined {
  const data: Profile | undefined = read(manifest);
  const object = (value: unknown) => value !== null && typeof value === 'object' && !Array.isArray(value);
  const names = (value: unknown) =>
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((name) => typeof name === 'string' && /^[a-zA-Z0-9_-]+$/.test(name));
  if (
    data?.owner !== 'agent-workflow-local' ||
    !Number.isSafeInteger(data.port) ||
    data.port < 1 ||
    data.port > 65535 ||
    typeof data.autoLaunch !== 'boolean' ||
    !object(data.agent) ||
    !Object.keys(data.agent).length ||
    !Object.values(data.agent).every((role) => role?.hidden === true) ||
    !object(data.command) ||
    !Object.keys(data.command).length ||
    !Object.values(data.command).every((command) => typeof command?.template === 'string') ||
    !names(data.servers) ||
    !names(data.skillNames) ||
    !Array.isArray(data.skills?.paths) ||
    !data.skills.paths.every((path) => typeof path === 'string' && isAbsolute(path))
  )
    return;
  return data;
}

function running(): Live | undefined {
  const current: Live | undefined = read(active);
  if (current?.owner !== 'agent-workflow-local' || !Number.isSafeInteger(current.pid) || current.pid <= 0) return;
  try {
    process.kill(current.pid, 0);
    return current;
  } catch {
    return undefined;
  }
}

function follow(profile: Profile) {
  if (followed) return;
  // 只消费一次启动机会，即使 AW 已打开或用户随后主动退出。
  followed = true;
  if (!profile.autoLaunch || !AW_DESKTOP || running()) return;
  const { executable, args } = AW_DESKTOP;
  if (!isAbsolute(executable) || !existsSync(executable)) return;
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !/^(?:AW_|OPENCODE_|ELECTRON_|NODE_|BUN_|VITE_|LD_|DYLD_|APPIMAGE$|APPDIR$)/i.test(key),
    ),
  );
  const child = spawn(executable, args, { env, cwd: homedir(), detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => console.warn('Agent Workflow could not be opened'));
  child.unref();
}

/** 通过本机私有管道按会话取连接信息。磁盘不保存模型请求头、MCP 或上下文密钥。 */
function bind(pipe: string, directory: string, sessionID: string): Promise<Binding | undefined> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(pipe);
    let data = '';
    socket.setEncoding('utf8');
    socket.setTimeout(5000, () => socket.destroy(new Error('Agent Workflow unavailable')));
    socket.once('error', reject);
    socket.once('connect', () => socket.write(`${JSON.stringify({ directory, sessionID })}\n`));
    socket.on('data', (chunk) => {
      data += chunk;
    });
    socket.once('end', () => {
      try {
        const result: Binding | null = JSON.parse(data);
        resolve(result ?? undefined);
      } catch {
        reject(new Error('Invalid Agent Workflow binding'));
      }
    });
  });
}

// 共用服务的原生会话默认看不到 AW 的工具与内置 Skill。原插件、已有授权、压缩和 LSP 配置均由宿主管理。
function extend(config: Config, profile: Profile) {
  const collides = (names: string[], entries: object | undefined) =>
    entries && names.some((name) => Object.hasOwn(entries, name));
  // 此文件独立安装。按 OpenCode 的工具名规则判断通配符是否也会屏蔽原有服务器。
  const overlapsMcp = Object.keys(config.mcp ?? {}).some((name) => {
    const prefix = `${name.replace(/[^a-zA-Z0-9_-]/g, '_')}_`;
    return profile.servers.some((server) => prefix.startsWith(`${server}_`) || `${server}_`.startsWith(prefix));
  });
  if (
    collides(Object.keys(profile.agent), config.agent) ||
    collides(Object.keys(profile.command), config.command) ||
    overlapsMcp
  )
    return false;
  const permission = typeof config.permission === 'string' ? { '*': config.permission } : (config.permission ?? {});
  const skill = 'skill' in permission ? permission.skill : undefined;
  const toolNames = profile.servers.map((name) => `${name}_*`);
  if (collides(toolNames, permission) || (skill && typeof skill === 'object' && collides(profile.skillNames, skill)))
    return false;
  const skills = 'skills' in config && config.skills && typeof config.skills === 'object' ? config.skills : {};
  const paths = 'paths' in skills && Array.isArray(skills.paths) ? skills.paths : [];
  const hidden = (names: string[]) => Object.fromEntries(names.map((name) => [name, 'deny']));
  // 目录重载会生成新的实例标识，AW 据此识别自己上次断开的动态 MCP。
  const awInstance = randomUUID();
  for (const agent of Object.values(profile.agent)) {
    if (agent?.options && typeof agent.options === 'object') Object.assign(agent.options, { awInstance });
  }
  Object.assign(config, {
    agent: { ...config.agent, ...profile.agent },
    command: { ...config.command, ...profile.command },
    skills: { ...skills, paths: [...new Set([...paths, ...profile.skills.paths])] },
    permission: {
      ...permission,
      ...hidden(toolNames),
      skill: {
        ...(typeof skill === 'string' ? { '*': skill } : typeof skill === 'object' ? skill : {}),
        ...hidden(profile.skillNames),
      },
    },
  });
  return true;
}

function scopedHooks(input: PluginInput, profile: Profile): Hooks {
  const joined = new Set<string>();
  let hostMcp: Config['mcp'];
  let pipe: string | undefined;
  let hooks: Promise<Hooks> | undefined;
  let installed = false;
  let awCompacts = false;
  let nativeAuto = true;

  async function load(binding: Binding) {
    const module: { default: PluginModule } = await import(binding.file);
    const inner = await module.default.server(input, binding.options);
    // 上下文钩子读取 AW 的窗口策略，但绝不对共享实例关闭原生压缩或改写子进程环境。
    const policy: WindowPolicy = hostMcp ? { mcp: structuredClone(hostMcp) } : {};
    await inner.config?.(policy);
    awCompacts = policy.compaction?.auto === false;
    return inner;
  }

  async function join(sessionID: string, agent: string) {
    if (!installed || !Object.hasOwn(profile.agent, agent)) {
      joined.delete(sessionID);
      return;
    }
    const current = running();
    if (!current?.pipe || current.port !== profile.port) {
      joined.clear();
      hooks = undefined;
      return;
    }
    if (current.pipe !== pipe) {
      joined.clear();
      hooks = undefined;
      pipe = current.pipe;
    }
    if (!joined.has(sessionID) || !hooks) {
      const binding = await bind(current.pipe, input.directory, sessionID);
      if (!binding || pipe !== current.pipe) return;
      hooks ??= load(binding).catch((error: unknown) => {
        hooks = undefined;
        throw error;
      });
      joined.add(sessionID);
    }
    return hooks;
  }
  const owned = (id: string | undefined) => (id && joined.has(id) ? hooks : undefined);
  return {
    config: async (config) => {
      hostMcp = config.mcp;
      installed = extend(config, profile);
      if (!installed) return;
      // 只有 AW 自建的会话产物目录采用独立托管的窗口策略。共享仓库内保持宿主配置。
      const current = running();
      const policy: WindowPolicy = config;
      if (
        current?.port === profile.port &&
        current.pipe &&
        current.filesRoot === dirname(input.directory) &&
        !policy.compaction
      ) {
        policy.compaction = { auto: false, prune: false, tail_turns: 0 };
      }
      nativeAuto = policy.compaction?.auto !== false;
    },
    event: async (info) => {
      const event = info.event;
      if (awCompacts && nativeAuto && event.type === 'session.error') {
        // 同一目录可能还有其他客户端的会话。只结束 AW 已认领且被模型拒绝的这一轮，
        // 让原有的空闲恢复流程完成交接，避免宿主和 AW 各发送一次压缩请求。
        const id = event.properties.sessionID;
        const name: string | undefined = event.properties.error?.name;
        if (name === 'ContextOverflowError' && id && joined.has(id) && pipe && running()?.pipe === pipe) {
          await input.client.session.abort({ path: { id }, query: { directory: input.directory } });
        }
      }
      if (event.type === 'session.idle') joined.delete(event.properties.sessionID);
      if (event.type === 'session.deleted' || event.type === 'session.compacted') {
        const id = event.type === 'session.deleted' ? event.properties.info.id : event.properties.sessionID;
        if (event.type === 'session.deleted') {
          joined.delete(id);
          await (await hooks)?.event?.(info);
        } else await (await owned(id))?.event?.(info);
      }
    },
    'experimental.chat.messages.transform': async (info, output) => {
      const user = output.messages.findLast((message) => message.info.role === 'user')?.info;
      if (user?.role !== 'user') return;
      await (await join(user.sessionID, user.agent))?.['experimental.chat.messages.transform']?.(info, output);
    },
    'experimental.chat.system.transform': async (info, output) =>
      (await owned(info.sessionID))?.['experimental.chat.system.transform']?.(info, output),
    'chat.params': async (info, output) => (await owned(info.sessionID))?.['chat.params']?.(info, output),
    'chat.headers': async (info, output) => (await owned(info.sessionID))?.['chat.headers']?.(info, output),
    'tool.execute.before': async (info, output) =>
      (await owned(info.sessionID))?.['tool.execute.before']?.(info, output),
    'tool.execute.after': async (info, output) => (await owned(info.sessionID))?.['tool.execute.after']?.(info, output),
    'shell.env': async (info, output) => (await owned(info.sessionID))?.['shell.env']?.(info, output),
  };
}

const external: PluginModule = {
  id: 'agent-workflow-local',
  server: async (input) => {
    // 无监听服务的 TUI 在 V1 返回 localhost 占位地址。只匹配用户选中的回环服务。
    if (process.env.AW_BUILTIN_SKILLS_DIR || input.serverUrl?.hostname !== '127.0.0.1') return {};
    const profile = readProfile();
    if (!profile || input.serverUrl.origin !== new URL(`http://127.0.0.1:${profile.port}`).origin) return {};
    try {
      follow(profile);
    } catch {
      console.warn('Agent Workflow could not be opened');
    }
    return scopedHooks(input, profile);
  },
};
export default external;
