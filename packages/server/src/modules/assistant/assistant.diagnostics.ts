import { basename, extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { WorkspaceDiagnosticsDTO, WorkspaceToolsDTO } from '@aw/shared';
import { execa } from 'execa';
import { createMessageConnection } from 'vscode-jsonrpc/node.js';
import { z } from 'zod';
import type { Clock } from '../../core/clock.ts';
import { toolEnvironment } from '../../core/tool-environment.ts';
import type { WorkspaceIntegrations } from '../opencode/index.ts';
import { read } from './assistant.workbench.ts';

type Report = WorkspaceDiagnosticsDTO['reports'][number];
type LspConfig = Extract<Exclude<WorkspaceIntegrations['lsp'], boolean | undefined>[string], { command: string[] }>;
const diagnostic = z.object({
  range: z.object({
    start: z.object({ line: z.number().int().nonnegative(), character: z.number().int().nonnegative() }),
  }),
  severity: z.literal([1, 2, 3, 4]).optional(),
  message: z.string(),
});
const notification = z.object({ uri: z.string(), diagnostics: z.array(diagnostic) });
const response = z.object({ kind: z.literal('full'), items: z.array(diagnostic) });
const severity = { 1: 'error', 2: 'warning', 3: 'information', 4: 'hint' } as const;
const defaultExtensions: Record<string, string[]> = {
  typescript: ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'],
  pyright: ['.py', '.pyi'],
  gopls: ['.go'],
  rust: ['.rs'],
  clangd: ['.c', '.h', '.cpp', '.hpp'],
  jdtls: ['.java'],
};
const language: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescriptreact',
  js: 'javascript',
  jsx: 'javascriptreact',
  py: 'python',
  rs: 'rust',
  md: 'markdown',
};
function configured({ lsp }: WorkspaceIntegrations) {
  return Object.entries(typeof lsp === 'object' ? lsp : {});
}
export function languagesOf(directory: string, config: WorkspaceIntegrations) {
  const languages: WorkspaceToolsDTO['languages'] = config.languages.map((service) => ({
    id: service.id,
    status: service.status,
    root: service.root,
    extensions: [],
  }));
  for (const [id, entry] of configured(config)) {
    const extensions = 'command' in entry ? (entry.extensions ?? defaultExtensions[id] ?? []) : [];
    const active = languages.filter((s) => s.id === id);
    if (active.length) for (const service of active) service.extensions = extensions;
    else languages.push({ id, root: directory, status: entry.disabled ? 'disabled' : 'configured', extensions });
  }
  return languages;
}
type Context = { directory: string; env: NodeJS.ProcessEnv; clock: Clock; offline: boolean };
async function inspect({ directory, env, clock, offline }: Context, config: LspConfig, path: string, text: string) {
  const [command, ...args] = config.command;
  if (!command) throw new Error('Language server command is missing');
  const child = execa(command, args, {
    cwd: directory,
    env: toolEnvironment({
      ...env,
      ...config.env,
      ...(offline && {
        OPENCODE_DISABLE_LSP_DOWNLOAD: '1',
        npm_config_offline: 'true',
        YARN_ENABLE_NETWORK: 'false',
        PIP_NO_INDEX: '1',
        UV_OFFLINE: '1',
      }),
    }),
    extendEnv: false,
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'ignore',
    reject: false,
    buffer: false,
    killDescendants: true,
  });
  // 进程启动失败时 stdin 已销毁，不能再发送 initialize。
  if (child.pid === undefined) {
    await child;
    throw new Error('Cannot start language server. Check the installed executable and PATH.');
  }
  const rpc = createMessageConnection(child.stdout, child.stdin);
  const rootUri = pathToFileURL(directory).href;
  const uri = pathToFileURL(join(directory, path)).href;
  const folders = [{ uri: rootUri, name: basename(directory) }];
  const pushed = Promise.withResolvers<z.infer<typeof diagnostic>[]>();
  const failed = Promise.withResolvers<never>();
  const cancel = clock.schedule(30000, () =>
    failed.reject(new Error('Language server did not report diagnostics in time')),
  );
  rpc.onClose(() => failed.reject(new Error('Language server disconnected before reporting diagnostics')));
  rpc.onError(() => failed.reject(new Error('Language server protocol error')));
  rpc.onRequest('workspace/configuration', (params) =>
    z
      .object({ items: z.array(z.unknown()) })
      .parse(params)
      .items.map(() => config.initialization ?? {}),
  );
  rpc.onRequest('workspace/workspaceFolders', () => folders);
  rpc.onRequest('client/registerCapability', () => null);
  rpc.onRequest('window/workDoneProgress/create', () => null);
  rpc.onNotification('textDocument/publishDiagnostics', (data) => {
    const event = notification.safeParse(data);
    if (event.success && event.data.uri === uri) pushed.resolve(event.data.diagnostics);
  });
  rpc.listen();
  async function run() {
    const info = z.object({ capabilities: z.object({ diagnosticProvider: z.unknown().optional() }) }).parse(
      await rpc.sendRequest('initialize', {
        processId: process.pid,
        rootUri,
        workspaceFolders: folders,
        initializationOptions: config.initialization,
        capabilities: {
          workspace: { configuration: true, workspaceFolders: true },
          textDocument: { publishDiagnostics: {}, diagnostic: {} },
        },
      }),
    );
    await rpc.sendNotification('initialized', {});
    const extension = extname(path).slice(1);
    await rpc.sendNotification('textDocument/didOpen', {
      textDocument: { uri, languageId: language[extension] ?? extension, version: 1, text },
    });
    if (!info.capabilities.diagnosticProvider) return pushed.promise;
    async function pull() {
      const data = await rpc.sendRequest('textDocument/diagnostic', { textDocument: { uri } });
      return response.parse(data).items;
    }
    return Promise.race([pushed.promise, pull()]);
  }
  try {
    const rows = await Promise.race([run(), failed.promise]);
    return rows.map(({ range, message, severity: rank }) => ({
      message,
      line: range.start.line + 1,
      column: range.start.character + 1,
      severity: severity[rank ?? 3],
    }));
  } finally {
    cancel();
    rpc.dispose();
    child.kill();
    await child;
  }
}
export async function diagnostics(context: Context, config: WorkspaceIntegrations, paths: string[]) {
  const reports: Report[] = [];
  for (const path of new Set(paths)) {
    const file = await read(context.directory, path);
    for (const [server, entry] of configured(config)) {
      if (entry.disabled || !('command' in entry)) continue;
      const extensions = entry.extensions ?? defaultExtensions[server];
      if (extensions?.length && !extensions.some((ext) => path.endsWith(ext))) continue;
      try {
        if (file.kind !== 'text') throw new Error('Select a text file within the workspace preview size limit');
        reports.push({ server, path, items: await inspect(context, entry, path, file.content) });
      } catch (error) {
        reports.push({ server, path, items: [], problem: error instanceof Error ? error.message : String(error) });
      }
    }
  }
  return { reports };
}
