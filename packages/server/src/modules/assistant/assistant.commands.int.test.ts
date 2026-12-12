import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DevelopmentRole, ErrorCode, PermissionMode } from '@aw/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createTestRepo } from '../../../test/helpers/git.ts';
import { expandAssistantCommand, listAssistantCommands, resolveAssistantCommand } from './assistant.commands.ts';

beforeEach(async () => {
  const home = await mkdtemp(join(tmpdir(), 'aw-cmd-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('XDG_CONFIG_HOME', join(home, '.config'));
  vi.stubEnv('OPENCODE_CONFIG_DIR', join(home, 'opencode'));
  vi.stubEnv('OPENCODE_CONFIG', join(home, 'user.jsonc'));
  await writeFile(join(home, 'user.jsonc'), '{// user config\n"command":{"review":{"template":"user $ARGUMENTS"}},}');
});
afterEach(() => vi.unstubAllEnvs());

it('项目与个人同名命令分别可选，参数保留引号分组，配置更新后重新选择', async () => {
  const { path } = await createTestRepo({
    files: {
      '.opencode/commands/review.md': '---\ndescription: 检查改动\n---\nreview $1 and $2',
      'opencode.json': JSON.stringify({ command: { check: { template: 'verify' } } }),
    },
  });
  const items = listAssistantCommands(path);
  expect(items.map((x) => x.name).sort()).toEqual(['check', 'review', 'review']);
  const project = items.find((x) => x.name === 'review' && x.source === 'project');
  const user = items.find((x) => x.source === 'user');
  expect(project?.description).toBe('检查改动');
  expect(project?.hints).toEqual(['$1', '$2']);
  const resolve = (id: string) =>
    resolveAssistantCommand(path, { id, arguments: '"file a" file b' }, DevelopmentRole.Plan, PermissionMode.Ask);
  expect(resolve(project?.id ?? '')).toBe('review file a and file b');
  expect(resolve(user?.id ?? '')).toBe('user "file a" file b');
  await writeFile(join(path, '.opencode/commands/review.md'), 'other');
  expect(() => resolve(project?.id ?? '')).toThrow(
    expect.objectContaining({ code: ErrorCode.AssistantCommandChanged }),
  );
});
it('预览、拒绝和只读模式不执行；明确允许后在本工作区执行且不对输出递归展开', async () => {
  const { path } = await createTestRepo();
  const root = join(path, '.opencode', 'command');
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'check.md'), 'verify $ARGUMENTS');
  const id = listAssistantCommands(path).find((x) => x.name === 'check')?.id ?? '';
  const command = { id, arguments: '!`printf value > result; cat result`' };
  const allowed = { ...command, confirmedShell: true };
  const denied = expect.objectContaining({ code: ErrorCode.AssistantCommandDenied });
  for (const role of [DevelopmentRole.Plan, DevelopmentRole.Readonly])
    expect(() => resolveAssistantCommand(path, allowed, role, PermissionMode.Full)).toThrow(denied);
  for (const mode of [PermissionMode.Ask, PermissionMode.Assisted])
    expect(() => resolveAssistantCommand(path, command, DevelopmentRole.Build, mode)).toThrow(denied);
  await expect(readFile(join(path, 'result'))).rejects.toMatchObject({ code: 'ENOENT' });
  const reviewed = resolveAssistantCommand(path, allowed, DevelopmentRole.Build, PermissionMode.Ask);
  expect(resolveAssistantCommand(path, command, DevelopmentRole.Build, PermissionMode.Full)).toBe(reviewed);
  expect(await expandAssistantCommand(path, reviewed, new AbortController().signal, process.env)).toBe('verify value');
  expect(await readFile(join(path, 'result'), 'utf8')).toBe('value');
});

it('个人命令可以在通用助手文件目录执行，不能把会话文件中的配置当成项目授权', async () => {
  const { path } = await createTestRepo({
    files: { 'opencode.json': JSON.stringify({ command: { project: { template: 'not trusted' } } }) },
  });
  const items = listAssistantCommands(path);
  const user = items.find((x) => x.source === 'user');
  const project = items.find((x) => x.source === 'project');
  const command = { id: user?.id ?? '', arguments: '!`pwd`' };
  expect(() => resolveAssistantCommand(path, command, undefined, PermissionMode.Ask)).toThrow(
    expect.objectContaining({ code: ErrorCode.AssistantCommandDenied }),
  );
  expect(resolveAssistantCommand(path, { ...command, confirmedShell: true }, undefined, PermissionMode.Ask)).toBe(
    'user !`pwd`',
  );
  expect(() =>
    resolveAssistantCommand(path, { id: project?.id ?? '', arguments: '' }, undefined, PermissionMode.Full),
  ).toThrow(expect.objectContaining({ code: ErrorCode.AssistantCommandChanged }));
});

it('展开逐段采用原始范围，只剥离应用变量，保留用户配置与代理', async () => {
  const { path } = await createTestRepo();
  const env = {
    ...process.env,
    AW_API_TOKEN: 'synthetic-api',
    AW_MCP_TOKEN: 'synthetic-mcp',
    VITE_AW_API_TOKEN: 'synthetic-renderer',
    OPENCODE_CONFIG_CONTENT: 'synthetic-config',
    OPENCODE_CONFIG: 'user.json',
    HTTPS_PROXY: 'http://proxy.invalid',
    USER_TOOL_KEY: 'user-secret',
  };
  const command =
    'first !`printf \'%s\' "$AW_API_TOKEN$AW_MCP_TOKEN$VITE_AW_API_TOKEN$OPENCODE_CONFIG_CONTENT"` second !`printf \'%s\' "$OPENCODE_CONFIG $HTTPS_PROXY $USER_TOOL_KEY"` end';
  expect(await expandAssistantCommand(path, command, new AbortController().signal, env)).toBe(
    'first  second user.json http://proxy.invalid user-secret end',
  );
});
