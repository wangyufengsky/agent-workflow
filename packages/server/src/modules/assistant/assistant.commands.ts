import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, sep } from 'node:path';
import {
  AppError,
  type AssistantCommand,
  type CommandDefinition,
  commandShell,
  DevelopmentRole,
  ErrorCode,
  PermissionMode,
  renderCommand,
} from '@aw/shared';
import { execa } from 'execa';
import { type ParseError, parse } from 'jsonc-parser';
import { parseDocument } from 'yaml';
import { z } from 'zod';
import { toolEnvironment } from '../../core/tool-environment.ts';
import { locateShell, matchesCheckoutHead, readCheckoutHead } from '../git/index.ts';

const entry = z.object({ template: z.string(), description: z.string().optional() });
const config = z.object({ command: z.record(z.string(), entry).optional() });
const file = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const invalid = (path: string) => new AppError(ErrorCode.ValidationFailed, 'Invalid OpenCode command', { path });

/** 仅读取选定来源的定义，预览不会初始化插件、Agent 或执行内嵌脚本。 */
export function listAssistantCommands(directory?: string) {
  const items = new Map<string, CommandDefinition>();
  function source(scope: CommandDefinition['source']) {
    function add(path: string, name: string, template: string, description = '') {
      const id = createHash('sha256')
        .update(JSON.stringify([scope, path, name, template, description]))
        .digest('hex');
      const hints = Array.from(new Set(template.match(/\$(?:ARGUMENTS|\d+)/gu)));
      items.set(id, { id, path, name, template, description, source: scope, hints });
    }
    function json(path: string) {
      if (!file(path)?.isFile()) return;
      const errors: ParseError[] = [];
      const parsed = config.safeParse(parse(readFileSync(path, 'utf8'), errors, { allowTrailingComma: true }));
      if (errors.length || !parsed.success) throw invalid(path);
      for (const [name, cmd] of Object.entries(parsed.data.command ?? {}))
        add(path, name, cmd.template, cmd.description);
    }
    function markdown(root: string, current = root) {
      if (!file(current)?.isDirectory()) return;
      for (const item of readdirSync(current, { withFileTypes: true })) {
        const path = join(current, item.name);
        if (item.isDirectory()) {
          markdown(root, path);
          continue;
        }
        if (!item.isFile() || !item.name.endsWith('.md')) continue;
        const text = readFileSync(path, 'utf8');
        const header = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u);
        const doc = header ? parseDocument(header[1] ?? '') : undefined;
        if (doc?.errors.length) throw invalid(path);
        const desc = doc?.get('description');
        add(
          path,
          relative(root, path).slice(0, -3).split(sep).join(':'),
          text.slice(header?.[0].length ?? 0).trim(),
          typeof desc === 'string' ? desc : '',
        );
      }
    }
    function files(root: string) {
      json(join(root, 'opencode.json'));
      json(join(root, 'opencode.jsonc'));
    }
    function folder(root: string) {
      if (!file(root)?.isDirectory()) return;
      files(root);
      for (const name of ['command', 'commands']) markdown(join(root, name));
    }
    return { json, folder, files };
  }
  if (directory) {
    const project = source('project');
    project.files(directory);
    project.folder(join(directory, '.opencode'));
  }
  const user = source('user');
  user.folder(join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'opencode'));
  user.folder(join(homedir(), '.opencode'));
  if (process.env.OPENCODE_CONFIG_DIR) user.folder(process.env.OPENCODE_CONFIG_DIR);
  if (process.env.OPENCODE_CONFIG) user.json(process.env.OPENCODE_CONFIG);
  return Array.from(items.values());
}

function findCommand(directory: string, role: DevelopmentRole | undefined, id: string) {
  const definition = listAssistantCommands(role === undefined ? undefined : directory).find((c) => c.id === id);
  if (!definition) throw new AppError(ErrorCode.AssistantCommandChanged, 'Command definition changed');
  return definition;
}

function checkShell(command: AssistantCommand, role: DevelopmentRole | undefined, mode: PermissionMode) {
  if (
    role === DevelopmentRole.Plan ||
    role === DevelopmentRole.Readonly ||
    (!command.confirmedShell && mode !== PermissionMode.Full)
  ) {
    throw new AppError(ErrorCode.AssistantCommandDenied, 'Shell expansion requires a writable role and approval');
  }
}

export function resolveAssistantCommand(
  directory: string,
  command: AssistantCommand,
  role: DevelopmentRole | undefined,
  mode: PermissionMode,
) {
  const text = renderCommand(findCommand(directory, role, command.id).template, command.arguments);
  if (commandShell(text).length) checkShell(command, role, mode);
  return text;
}

/** 只有内嵌脚本需要在排队前固定工作树分支或产物目录。普通文本仍核对选中的定义版本。 */
export function selectAssistantCommand(
  directory: string,
  command: AssistantCommand,
  role: DevelopmentRole | undefined,
  mode: PermissionMode,
  prepareOutputs: () => string,
) {
  const text = resolveAssistantCommand(directory, command, role, mode);
  const shell = commandShell(text).length > 0;
  const head = shell && role ? readCheckoutHead(directory) : undefined;
  const outputs = shell && !role ? prepareOutputs() : undefined;
  return {
    text,
    shell,
    checkVersion: () => findCommand(directory, role, command.id),
    verify(
      current: string,
      currentRole: DevelopmentRole | undefined,
      permission: PermissionMode,
      filesIdentity?: string,
    ) {
      if (current !== directory || (role ? !head || !matchesCheckoutHead(current, head) : outputs !== filesIdentity))
        throw new AppError(ErrorCode.AssistantWorkspaceUnavailable, 'The command checkout changed');
      checkShell(command, currentRole, permission);
    },
  };
}

export type SelectedCommand = ReturnType<typeof selectAssistantCommand>;

/** OpenCode 1.19.0 在服务启动目录展开脚本。已确认的脚本需在实际会话目录执行。 */
export async function expandAssistantCommand(
  directory: string,
  text: string,
  signal: AbortSignal,
  env: NodeJS.ProcessEnv,
  verify?: () => void,
) {
  const snippets = commandShell(text);
  if (!snippets.length) return text;
  const userEnv = toolEnvironment(env);
  const shell = await locateShell(userEnv);
  let offset = 0,
    expanded = '';
  for (const { script, start, end } of snippets) {
    signal.throwIfAborted();
    verify?.();
    const result = await execa(shell, ['-c', script], {
      cwd: directory,
      env: userEnv,
      extendEnv: false,
      cancelSignal: signal,
      killDescendants: true,
      stdin: 'ignore',
      reject: false,
    });
    if (result.failed)
      throw new AppError(ErrorCode.OpencodeRequestFailed, 'Command expansion failed', {
        exitCode: result.exitCode,
        stderr: result.stderr,
      });
    expanded += text.slice(offset, start) + result.stdout;
    offset = end;
  }
  return expanded + text.slice(offset);
}
