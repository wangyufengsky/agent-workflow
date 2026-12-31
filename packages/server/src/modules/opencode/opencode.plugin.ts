import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SkillName } from '@aw/builtin';
import {
  ASSISTANT_DIR,
  ASSISTANT_FILES_DIR,
  MCP_ASSISTANT_SERVER_NAME,
  MCP_SERVER_NAME,
  OPENCODE_ASSISTANT_AGENT,
  type OpencodeConnection,
  OpencodeIssue,
  OpencodeMode,
  opencodeToolName,
} from '@aw/shared';
import { z } from 'zod';
import type { AppConfig } from '../../core/config.ts';
import type { Logger } from '../../core/logger.ts';
import { host } from '../../core/platform.ts';
import { bridgeOptions, buildOpencodeProfile, OFFLINE_CONFIG, type OpencodeConfigInput } from './opencode.config.ts';

const signature = '// Agent Workflow local bridge ';
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const owner = 'agent-workflow-local';
const request = z.object({ sessionID: z.string().min(1), directory: z.string().min(1) });

class FileConflict extends Error {}

/** 只更新未被手改的自有文件。写新文件时排他创建，已有文件在同一目录原子替换。 */
async function writeOwned(file: string, value: string, owned: (text: string) => boolean, replace = true) {
  try {
    if (!(await lstat(file)).isFile()) throw new FileConflict();
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    await writeFile(file, value, { flag: 'wx', mode: 0o600 });
    return;
  }
  const before = await readFile(file, 'utf8');
  if (before === value) return;
  if (!owned(before)) throw new FileConflict();
  if (!replace) return;
  const temp = `${file}.${randomUUID()}`;
  await writeFile(temp, value, { flag: 'wx', mode: 0o600 });
  await rename(temp, file);
}

function ownedJson(value: string) {
  try {
    return JSON.parse(value)?.owner === owner;
  } catch {
    return false;
  }
}

type PluginDeps = {
  home: string;
  config: Pick<AppConfig, 'opencodePluginFile' | 'desktop' | 'skillsDir' | 'dataDir'>;
  contextEnabled(): boolean;
  prompts: OpencodeConfigInput['prompts'];
  managedNames(): string[];
  log: Logger;
};

function profileOf({ config, prompts, managedNames }: PluginDeps, source: string) {
  const profile = buildOpencodeProfile({ prompts, skillsDir: config.skillsDir });
  const servers = [MCP_SERVER_NAME, MCP_ASSISTANT_SERVER_NAME, ...managedNames().map(opencodeToolName).sort()];
  const revision = digest(JSON.stringify([digest(source), profile, servers]));
  // 宿主会话默认看不到 AW 工具。每个隐藏角色只恢复原本可见的一组，保留角色的精确拒绝与白名单。
  const agent = Object.fromEntries(
    Object.entries(profile.agent).map(([name, role]) => {
      const defaults =
        '*' in role.permission
          ? {}
          : Object.fromEntries(
              servers
                .filter((server) =>
                  name === OPENCODE_ASSISTANT_AGENT ? server !== MCP_SERVER_NAME : server !== MCP_ASSISTANT_SERVER_NAME,
                )
                .map((server) => [`${server}_*`, 'allow']),
            );
      return [
        name,
        { ...role, hidden: true, options: { awProfile: revision }, permission: { ...defaults, ...role.permission } },
      ];
    }),
  );
  return { ...profile, agent, revision, servers, skillNames: Object.values(SkillName) };
}

/** 不改用户的配置文件和插件清单。V1 还会扫描用户主目录的 .opencode，与 XDG 配置并存。 */
export function createLocalPlugin(deps: PluginDeps) {
  const { home, config, log } = deps;
  const root = join(home, '.opencode');
  const file = join(root, 'plugins', 'agent-workflow.js');
  const folder = join(root, 'agent-workflow');
  const active = join(folder, 'active.json');
  const identity = randomUUID();
  let issue: OpencodeIssue | undefined;
  let revision: string | undefined;
  let listening: string | undefined;
  let installed = false;

  // 同一台机器上可以打开多份 AW 数据目录，插件只能归一个运行中的后端所有。
  function canClaim(value: string) {
    if (!ownedJson(value)) return false;
    const claim = JSON.parse(value);
    if (claim.identity === identity) return true;
    if (!Number.isSafeInteger(claim.pid) || claim.pid <= 0) return false;
    try {
      process.kill(claim.pid, 0);
      return false;
    } catch (error) {
      return error instanceof Error && 'code' in error && error.code === 'ESRCH';
    }
  }

  async function announce(port: number) {
    const filesRoot =
      listening && deps.contextEnabled()
        ? join(await realpath(config.dataDir), ASSISTANT_DIR, ASSISTANT_FILES_DIR)
        : undefined;
    await writeOwned(
      active,
      JSON.stringify({ owner, identity, pid: process.pid, port, pipe: listening, filesRoot }),
      canClaim,
    );
  }

  async function install(connection: OpencodeConnection) {
    try {
      if (!isAbsolute(home) || (config.desktop && !isAbsolute(config.desktop.executable)))
        throw new Error('Invalid path');
      const source = await readFile(join(dirname(config.opencodePluginFile), 'external.js'), 'utf8');
      const body = `const AW_DESKTOP = ${JSON.stringify(config.desktop ?? null)};\n${source}`;
      await mkdir(folder, { recursive: true, mode: 0o700 });
      if (!(await lstat(folder)).isDirectory()) throw new FileConflict();
      const port = connection.mode === OpencodeMode.Managed ? 0 : connection.port;
      await announce(port);
      installed = true;
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      await writeOwned(
        file,
        `${signature + digest(body)}\n${body}`,
        (before) => {
          const eol = before.indexOf('\n');
          return before.slice(0, eol) === signature + digest(before.slice(eol + 1));
        },
        config.desktop !== undefined,
      ); // 独立运行的后端不能清空已安装桌面的启动入口。
      const profile = profileOf(deps, source);
      await writeOwned(
        join(folder, 'profile.json'),
        JSON.stringify({ owner, port, autoLaunch: connection.autoLaunch, ...profile }),
        ownedJson,
      );
      revision = profile.revision;
      issue = undefined;
    } catch (error) {
      issue = error instanceof FileConflict ? OpencodeIssue.Conflict : OpencodeIssue.PluginInstall;
      log.warn({ issue }, 'could not install OpenCode plugin');
    }
  }

  /** 密钥只在当前连接内流转。插件给出会话和目录，后端核实归属后才提供桥接配置。 */
  async function connect(
    port: number,
    input: OpencodeConfigInput,
    headers: Record<string, string>,
    owns: (sessionID: string, directory: string) => boolean,
  ) {
    const pipe = await host.bridgePipe();
    const server = createServer((socket) => {
      socket.setTimeout(5000, () => socket.destroy());
      socket.on('error', () => socket.destroy());
      socket.setEncoding('utf8');
      let body = '';
      socket.on('data', (chunk) => {
        body += chunk;
        if (body.length > 65536) return socket.destroy();
        if (!body.includes('\n')) return;
        socket.removeAllListeners('data');
        try {
          const { sessionID, directory } = request.parse(JSON.parse(body));
          const result = owns(sessionID, directory)
            ? {
                file: pathToFileURL(input.pluginFile).href,
                options: {
                  ...bridgeOptions(input),
                  skillsDir: input.skillsDir,
                  externalHeaders: headers,
                  ...(input.offline && { blockedProviders: Object.keys(OFFLINE_CONFIG.provider) }),
                  dynamicServers: Object.keys(input.managedMcp ?? {}).length,
                },
              }
            : null;
          socket.end(JSON.stringify(result));
        } catch {
          socket.destroy();
        }
      });
    });
    async function close() {
      if (listening === pipe.path) {
        listening = undefined;
        try {
          await announce(port);
        } catch {
          log.warn('OpenCode plugin state could not be cleared');
        }
      }
      if (server.listening) await new Promise<void>((done) => server.close(() => done()));
      await pipe.dispose();
    }
    try {
      server.listen(pipe.path);
      await once(server, 'listening');
      listening = pipe.path;
      await announce(port);
      return close;
    } catch (error) {
      await close();
      throw error;
    }
  }

  async function shutdown() {
    if (!installed) return;
    try {
      if (JSON.parse(await readFile(active, 'utf8')).identity === identity) await unlink(active);
    } catch {
      log.warn('OpenCode plugin state was removed or replaced');
    }
  }

  return { install, connect, shutdown, issue: () => issue, revision: () => revision };
}
export type LocalPlugin = ReturnType<typeof createLocalPlugin>;
