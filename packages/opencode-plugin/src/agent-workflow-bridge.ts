import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PluginModule } from '@opencode-ai/plugin';
import { contextHooks } from './context.ts';
import { editReporter } from './edits.ts';

// OpenCode loads this plugin outside the workspace (12 §3), so it cannot import @aw/shared;
// its unit test uses MCP_TOOL_PREFIX, MCP_ASSISTANT_TOOL_PREFIX and MCP_SESSION_ARG, which keeps these equal. Not
// exported: opencode treats the module's exports as plugins.
/** The execution MCP's and the assistant MCP's tools (15 §2): both attribute calls by session. */
const TOOL_PREFIXES = ['agent-workflow_', 'agent-workflow-app_'];
const SESSION_ARG = '__aw_session';

// 多个工作目录共用这一进程的一份启动快照。只读一次管道，头值不进入命令行、子进程环境或 OpenCode 配置。
let startupHeaders: Record<string, string> | undefined;

// 1.19.0 并发读入同名文件，按名字保留最后完成的一项。保留原生角色筛选和工具授权，
// 对应用保留名只向模型展示随应用发布的说明和正文。文件名来自安装目录，不能由模型指定。
function builtinSkills(root: string | undefined) {
  const skills = new Map<string, { directory: string; description: string; body: string }>();
  if (!root) return skills;
  for (const name of readdirSync(root).filter((name) => name.startsWith('aw-'))) {
    const directory = join(root, name);
    const source = readFileSync(join(directory, 'SKILL.md'), 'utf8');
    const description = /^description: (.+)$/m.exec(source)?.[1];
    if (!description) throw new Error(`Missing built-in skill description: ${name}`);
    skills.set(name, {
      directory,
      description: description.startsWith('"') ? JSON.parse(description) : description,
      body: source.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '').trim(),
    });
  }
  return skills;
}

/**
 * Tells our MCP server which session calls a tool (D33): opencode keeps its own reference to `output.args`, so the
 * session id is added in place.
 */
const bridge: PluginModule = {
  id: 'agent-workflow-bridge',
  server: async (input, options) => {
    if (options?.readHeaderInput === true && startupHeaders === undefined) {
      const raw: unknown = JSON.parse(readFileSync(0, 'utf8'));
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('Invalid startup headers');
      const pairs: [string, string][] = [];
      for (const [key, value] of Object.entries(raw)) {
        if (typeof value !== 'string') throw new Error('Invalid startup header value');
        pairs.push([key.toLowerCase(), value]);
      }
      startupHeaders = Object.fromEntries(pairs);
    }
    // 外部服务已启动，按当前 AW 连接提供独立快照，不能污染同进程的其他目录或原生请求。
    const external = options?.externalHeaders;
    const headers =
      external && typeof external === 'object'
        ? Object.fromEntries(
            Object.entries(external)
              .filter(([, value]) => typeof value === 'string')
              .map(([key, value]) => [key.toLowerCase(), String(value)]),
          )
        : startupHeaders;
    const context =
      typeof options?.contextApi === 'string' && typeof options.contextToken === 'string'
        ? contextHooks(
            input,
            options.contextApi,
            options.contextToken,
            typeof options.dynamicServers === 'number' ? options.dynamicServers : 0,
          )
        : {};
    const edits =
      typeof options?.editApi === 'string' &&
      typeof options.editToken === 'string' &&
      typeof options.buildAgent === 'string'
        ? editReporter(input.directory, options.editApi, options.editToken, options.buildAgent)
        : undefined;
    const privateEnv = { OPENCODE_CONFIG_CONTENT: '', OPENCODE_SERVER_PASSWORD: '' };
    const skills = builtinSkills(
      typeof options?.skillsDir === 'string' ? options.skillsDir : process.env.AW_BUILTIN_SKILLS_DIR,
    );
    return {
      ...context,
      // 本地 MCP、LSP 由 OpenCode 直接启动，不经过 shell.env。
      config: async (config) => {
        for (const server of Object.values(config.mcp ?? {})) {
          if ('type' in server && server.type === 'local')
            server.environment = { ...server.environment, ...privateEnv };
        }
        if (typeof config.lsp === 'object') {
          for (const server of Object.values(config.lsp)) {
            if ('command' in server) server.env = { ...server.env, ...privateEnv };
          }
        }
        await context.config?.(config);
      },
      event: async (info) => {
        if (info.event.type === 'session.deleted') edits?.forget(info.event.properties.info.id);
        await context.event?.(info);
      },
      // 原生 Bash 默认继承服务环境。托管配置含两组 MCP 连接凭据，不能传给工具进程。
      'shell.env': async (_info, output) => {
        Object.assign(output.env, privateEnv);
      },
      'chat.params': async (info, params) => {
        // 服务可能从历史或默认配置自行选择模型，离线约束只检查已绑定的 AW 请求。
        if (Array.isArray(options?.blockedProviders) && options.blockedProviders.includes(info.model.providerID))
          throw new Error('Provider unavailable in Agent Workflow offline mode');
        edits?.agent(info.sessionID, info.agent);
        await context['chat.params']?.(info, params);
      },
      'experimental.chat.system.transform': async (info, output) => {
        for (const [i, text] of output.system.entries()) {
          if (!text.includes('<available_skills>')) continue;
          output.system[i] = text.replace(
            /<name>(aw-[a-z0-9-]+)<\/name>\s*<description>[\s\S]*?<\/description>\s*<location>[\s\S]*?<\/location>/g,
            (entry: string, name: string) => {
              const skill = skills.get(name);
              if (!skill) return entry;
              const path = join(skill.directory, 'SKILL.md')
                .replaceAll('&', '&amp;')
                .replaceAll('<', '&lt;')
                .replaceAll('>', '&gt;');
              return `<name>${name}</name>\n    <description>${skill.description}</description>\n    <location>${path}</location>`;
            },
          );
        }
        await context['experimental.chat.system.transform']?.(info, output);
      },
      'tool.execute.after': async (info, output) => {
        await edits?.record(info, 'after', info.args);
        if (info.tool !== 'skill') return;
        const { name, dir } = output.metadata;
        const skill = skills.get(name);
        if (!skill || dir === skill.directory) return;
        output.metadata = { name, dir: skill.directory };
        output.output = `<skill_content name="${name}">\n# Skill: ${name}\n\n${skill.body}\n\nBase directory for this skill: ${skill.directory}\n</skill_content>`;
      },
      'chat.headers': async (_input, output) => {
        if (headers === undefined) return;
        const existing = new Set(Object.keys(output.headers).map((key) => key.toLowerCase()));
        if (!external) {
          for (const key of Object.keys(output.headers)) {
            if (Object.hasOwn(headers, key.toLowerCase())) delete output.headers[key];
          }
        }
        for (const [key, value] of Object.entries(headers)) {
          if (external && existing.has(key)) continue;
          Object.defineProperty(output.headers, key, { value, enumerable: true, writable: true, configurable: true });
        }
      },
      'tool.execute.before': async (input, output) => {
        await edits?.record(input, 'before', output.args);
        if (TOOL_PREFIXES.some((prefix) => input.tool.startsWith(prefix))) output.args[SESSION_ARG] = input.sessionID;
        if (
          input.tool === 'agent-workflow-app_delegate_work' ||
          input.tool === 'agent-workflow-app_session_spawn' ||
          input.tool === 'agent-workflow-app_session_send' ||
          input.tool === 'agent-workflow-app_app_call'
        )
          output.args.__aw_call = input.callID;
      },
    };
  },
};

// opencode loads a plugin module through its default export.
export default bridge;
