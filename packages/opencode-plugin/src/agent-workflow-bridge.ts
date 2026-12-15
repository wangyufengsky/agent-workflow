import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hasModelContent } from '@aw/shared/context';
import type { PluginModule } from '@opencode-ai/plugin';
import { contextHooks } from './context.ts';
import { editReporter } from './edits.ts';
import { object } from './wire.ts';

// 插件在工作区外运行。构建脚本只内联共享上下文模块，其余名称和错误码由共享常量的单测校验。
// OpenCode 会把本模块导出视为插件，故不额外导出常量。
/** The execution MCP's and the assistant MCP's tools (15 §2): both attribute calls by session. */
const TOOL_PREFIXES = ['agent-workflow_', 'agent-workflow-app_'];
const SESSION_ARG = '__aw_session';
const WAIT_TOOL = 'agent-workflow-app_wait_for_sessions';

function waitRejected(error: string) {
  // 只有服务端明确拒绝登记才能重试。超时、连接中断和未知回执均不能排除已经写入。
  try {
    const result: unknown = JSON.parse(error);
    return (
      object(result) &&
      (result.code === 'ASSISTANT_SESSION_SCOPE' ||
        result.code === 'ASSISTANT_WAIT_CYCLE' ||
        result.code === 'VALIDATION_FAILED')
    );
  } catch {
    return false;
  }
}

const KEYED_TOOLS = new Set(
  [
    'delegate_work',
    'contact_session',
    'reply_session',
    'inspect_session_request',
    'check_session_task',
    'wait_for_sessions',
    'manage_session_schedule',
    'report_schedule_result',
    'cancel_session_work',
  ].map((name) => 'agent-workflow-app_' + name),
);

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
    const context =
      typeof options?.contextApi === 'string' && typeof options.contextToken === 'string'
        ? contextHooks(input, options.contextApi, options.contextToken)
        : {};
    const edits =
      typeof options?.editApi === 'string' &&
      typeof options.editToken === 'string' &&
      typeof options.buildAgent === 'string'
        ? editReporter(input.directory, options.editApi, options.editToken, options.buildAgent)
        : undefined;
    // 一旦开始登记等待，同一物理会话不能在本轮继续调用原生工具或外部 MCP。
    const waiting = new Map<string, string>();
    const privateEnv = { OPENCODE_CONFIG_CONTENT: '', OPENCODE_SERVER_PASSWORD: '' };
    const skills = builtinSkills(process.env.AW_BUILTIN_SKILLS_DIR);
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
        if (info.event.type === 'session.deleted') {
          edits?.forget(info.event.properties.info.id);
          waiting.delete(info.event.properties.info.id);
        }
        await context.event?.(info);
      },
      // 原生 Bash 默认继承服务环境。托管配置含两组 MCP 连接凭据，不能传给工具进程。
      'shell.env': async (_info, output) => {
        Object.assign(output.env, privateEnv);
      },
      'chat.message': async (info, out) => {
        waiting.delete(info.sessionID);
        await context['chat.message']?.(info, out);
      },
      'chat.params': async (info, params) => {
        edits?.agent(info.sessionID, info.agent);
        await context['chat.params']?.(info, params);
      },
      'experimental.chat.messages.transform': async (info, output) => {
        // 1.19 抛出 MCP 错误时没有 tool.execute.after。只核对本步原生工具终态，必须在裁剪历史之前读取。
        const latest = output.messages.findLast(hasModelContent);
        if (latest?.info.role === 'assistant') {
          const { sessionID } = latest.info;
          const call = waiting.get(sessionID);
          if (
            call &&
            latest.parts.some(
              (p) =>
                p.type === 'tool' &&
                p.tool === WAIT_TOOL &&
                p.sessionID === sessionID &&
                p.callID === call &&
                p.state.status === 'error' &&
                waitRejected(p.state.error),
            )
          )
            waiting.delete(sessionID);
        }
        await context['experimental.chat.messages.transform']?.(info, output);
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
        if (startupHeaders === undefined) return context['chat.headers']?.(_input, output);
        for (const key of Object.keys(output.headers)) {
          if (Object.hasOwn(startupHeaders, key.toLowerCase())) delete output.headers[key];
        }
        for (const [key, value] of Object.entries(startupHeaders)) {
          Object.defineProperty(output.headers, key, { value, enumerable: true, writable: true, configurable: true });
        }
        await context['chat.headers']?.(_input, output);
      },
      'tool.execute.before': async (input, output) => {
        const checkWaiting = () => {
          if (waiting.has(input.sessionID)) throw new Error('Wait registered. End the turn before further actions.');
        };
        checkWaiting();
        await context['tool.execute.before']?.(input, output);
        // 同批可并发校验权限，期间另一项可能已开始登记等待。
        checkWaiting();
        if (input.tool === WAIT_TOOL) waiting.set(input.sessionID, input.callID);
        await edits?.record(input, 'before', output.args);
        if (TOOL_PREFIXES.some((prefix) => input.tool.startsWith(prefix))) output.args[SESSION_ARG] = input.sessionID;
        if (KEYED_TOOLS.has(input.tool)) output.args.__aw_call = input.callID;
      },
    };
  },
};

// opencode loads a plugin module through its default export.
export default bridge;
