import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  AppError,
  type AssistantCommand,
  type CommandDefinition,
  commandReferences,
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
import { insideDir } from '../../core/output-path.ts';
import { toolEnvironment } from '../../core/tool-environment.ts';
import { locateShell, matchesCheckoutHead, readCheckoutHead } from '../git/index.ts';
import type { OpencodeClient } from '../opencode/index.ts';

const entry = z.object({
  template: z.string(),
  description: z.string().optional(),
  model: z.string().optional(),
  agent: z.string().optional(),
  subtask: z.boolean().optional(),
});
type Routing = { agent?: string | undefined; model?: string | undefined; subtask?: boolean | undefined };
function hostId(name: string, template: string, description: string, { agent, subtask, model }: Routing) {
  return (
    'host:' +
    createHash('sha256')
      .update(JSON.stringify([name, template, description, agent, subtask ?? false, model]))
      .digest('hex')
  );
}
const config = z.object({ command: z.record(z.string(), entry).optional() });
const file = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const invalid = (path: string) => new AppError(ErrorCode.ValidationFailed, 'Invalid OpenCode command', { path });

/** 仅读取选定来源的定义，预览不会初始化插件、Agent 或执行内嵌脚本。 */
export function listAssistantCommands(directory?: string) {
  const items = new Map<string, CommandDefinition & { effectiveId: string }>();
  function source(scope: CommandDefinition['source']) {
    function add(path: string, name: string, template: string, description = '', routing: Routing = {}) {
      if (name === 'aw-explicit') return;
      const id = createHash('sha256')
        .update(JSON.stringify([scope, path, name, template, description]))
        .digest('hex');
      const hints = Array.from(new Set(template.match(/\$(?:ARGUMENTS|\d+)/gu)));
      items.set(id, {
        id,
        path,
        name,
        template,
        description,
        source: scope,
        hints,
        effectiveId: hostId(name, template, description, routing),
      });
    }
    function json(path: string) {
      if (!file(path)?.isFile()) return;
      const errors: ParseError[] = [];
      const parsed = config.safeParse(parse(readFileSync(path, 'utf8'), errors, { allowTrailingComma: true }));
      if (errors.length || !parsed.success) throw invalid(path);
      for (const [name, cmd] of Object.entries(parsed.data.command ?? {}))
        add(path, name, cmd.template, cmd.description, cmd);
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
        const agent = doc?.get('agent');
        const model = doc?.get('model');
        add(
          path,
          relative(root, path).slice(0, -3).split(sep).join(':'),
          text.slice(header?.[0].length ?? 0).trim(),
          typeof desc === 'string' ? desc : '',
          {
            agent: typeof agent === 'string' ? agent : undefined,
            model: typeof model === 'string' ? model : undefined,
            subtask: doc?.get('subtask') === true,
          },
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

/** 固定宿主实际生效的定义。ID 和本地模板分开，断线、失效时绝不改走另一条路径。 */
async function hostCommands(opencode: OpencodeClient, directory: string): Promise<CommandDefinition[]> {
  const definitions = await opencode.nativeCommands(directory);
  return definitions.flatMap(({ name, source, template, description, agent, subtask, model, hints }) => {
    if (source !== 'command' || ['aw-explicit', 'init', 'review'].includes(name)) return [];
    const id = hostId(name, template, description ?? '', { agent, subtask, model });
    return [
      {
        id,
        name,
        template,
        description: description ?? '',
        source: 'opencode',
        path: '',
        native: true,
        hints,
        ...(model && { model }),
        ...((agent || subtask) && { changesRole: true }),
      },
    ];
  });
}

export async function commandCatalog(
  opencode: OpencodeClient,
  directory: string,
  project: boolean,
  preferred: string | null,
  sessionId?: string | null,
  templateProjectDirectory?: string,
) {
  const failed: Array<'local' | 'host' | 'models'> = [];
  let local: ReturnType<typeof listAssistantCommands> = [];
  try {
    // Only read disk templates for a trusted project when outside a workspace; never pass repoPath to OpenCode here.
    local = listAssistantCommands(project ? directory : templateProjectDirectory);
  } catch {
    failed.push('local');
  }
  const host = await hostCommands(opencode, directory).catch(() => {
    failed.push('host');
    return [];
  });
  const catalog = host.length ? await opencode.listModels(directory).catch(() => undefined) : undefined;
  if (host.length && !catalog) failed.push('models');
  let model = preferred;
  if (!model && catalog) {
    const current = sessionId
      ? await opencode.sessionPolicy({ sessionId, directory }).catch(() => undefined)
      : undefined;
    model =
      current?.model ??
      catalog.defaultModel ??
      (await opencode.defaultToolModel(directory).catch(() => undefined)) ??
      null;
  }
  const items = host.map((cmd) => {
    const matches = local.filter((item) => item.effectiveId === cmd.id && (project || item.source !== 'project'));
    local = local.filter((item) => !(item.effectiveId === cmd.id && (project || item.source !== 'project')));
    const file = matches.length === 1 ? matches[0] : undefined;
    return {
      ...cmd,
      ...(file && { path: file.path, source: file.source }),
      ...(cmd.model &&
        catalog &&
        !catalog.available.some((m) => m.providerId + '/' + m.modelId === cmd.model) && { modelUnavailable: true }),
    };
  });
  return {
    items: [...items, ...local.map(({ effectiveId: _, ...template }) => template)],
    failed,
    directory,
    ...(model && { model }),
  };
}

const changed = () => new AppError(ErrorCode.AssistantCommandChanged, 'Command definition changed');
function findCommand(
  directory: string,
  role: DevelopmentRole | undefined,
  id: string,
  templateProjectDirectory?: string,
) {
  const definition = listAssistantCommands(role === undefined ? templateProjectDirectory : directory).find(
    (c) => c.id === id,
  );
  if (!definition) throw changed();
  return definition;
}

/** 1.19.0 在会话权限检查之前读取 @文件。只检查路径，不预读内容。 */
function checkNative(
  directory: string,
  role: DevelopmentRole | undefined,
  definition: CommandDefinition,
  text: string,
) {
  if (
    (role && role !== DevelopmentRole.Build) ||
    !definition.native ||
    definition.changesRole ||
    commandShell(text).length
  )
    throw new AppError(ErrorCode.AssistantCommandDenied, 'Command requires template mode');
  for (const reference of commandReferences(text)) {
    const path = resolve(directory, reference);
    // 不存在的普通标识符（如 @Component）只是文字。实际存在的无后缀路径也会被宿主读取。
    try {
      if (!insideDir(directory, path) || reference.startsWith('~')) throw new Error();
      // 非 Git 目录下宿主以文件系统根为基准。只核对同名条目是否存在，不读取目录或文件内容。
      if (/^[\w-]+$/u.test(reference) && !file(path) && (role || !file(resolve(directory, sep, reference)))) continue;
      if ((role || isAbsolute(reference)) && insideDir(realpathSync(directory), realpathSync(path))) continue;
    } catch {
      // 目标消失、链接损坏或无法确认真实路径时，保留原引用供用户改为附件。
    }
    throw new AppError(ErrorCode.AssistantCommandDenied, 'Use an explicit attachment for this reference', {
      reference,
    });
  }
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
  definition: CommandDefinition = findCommand(directory, role, command.id),
) {
  const text = renderCommand(definition.template, command.arguments);
  if (commandShell(text).length) checkShell(command, role, mode);
  return text;
}

/** 本地老草稿仍按原 ID 取模板。宿主版本在选择和出队后各查询一次。 */
export async function selectAssistantCommand(
  opencode: OpencodeClient,
  directory: string,
  command: AssistantCommand,
  role: DevelopmentRole | undefined,
  mode: PermissionMode,
  prepareOutputs: () => string,
  templateProjectDirectory?: string,
) {
  async function effective() {
    if (!command.id.startsWith('host:')) return findCommand(directory, role, command.id, templateProjectDirectory);
    const definition = (
      await hostCommands(opencode, directory).catch(() => {
        throw new AppError(ErrorCode.OpencodeRequestFailed, 'Could not load host commands');
      })
    ).find((c) => c.id === command.id);
    if (!definition) throw changed();
    return definition;
  }
  const definition = await effective();
  const text = resolveAssistantCommand(directory, command, role, mode, definition);
  const shell = commandShell(text).length > 0;
  const native =
    command.mode === 'native'
      ? { name: definition.name, arguments: command.arguments, model: definition.model }
      : undefined;
  if (native) checkNative(directory, role, definition, text);
  const head = shell && role ? readCheckoutHead(directory) : undefined;
  const outputs = shell && !role ? prepareOutputs() : undefined;
  return {
    text,
    shell,
    native,
    // 斜线回显保存在本地历史，不能作为附加消息把原始参数再发一次。
    extra(message: string) {
      const line = ('/' + definition.name + ' ' + command.arguments).trim();
      // 续聊上下文仍保留原命令名和任何额外文字。
      return message === line || message.startsWith(line + '\n')
        ? '/' + definition.name + message.slice(line.length)
        : message;
    },
    async checkVersion(current: string, currentRole: DevelopmentRole | undefined) {
      if (current !== directory || currentRole !== role) throw changed();
      await effective();
    },
    verifyNative() {
      if (native) checkNative(directory, role, definition, text);
    },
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

export type SelectedCommand = Awaited<ReturnType<typeof selectAssistantCommand>>;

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
