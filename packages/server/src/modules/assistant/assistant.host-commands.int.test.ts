import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join, parse, relative, sep } from 'node:path';
import {
  AppError,
  createConversationOp,
  DevelopmentRole,
  ErrorCode,
  listAssistantCommandsOp,
  openDevelopmentConversationOp,
  ServerEventType,
  sendAssistantMessageOp,
  trustDevelopmentProjectOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

let t: TestApp;
const host = { source: 'command' as const, name: 'shortcut', template: 'HOST $ARGUMENTS', hints: ['$ARGUMENTS'] };
const context = { page: 'home' as const, params: {} };
beforeEach(async () => {
  t = await createTestApp();
  const config = join(t.dataDir, 'user.json');
  vi.stubEnv('OPENCODE_CONFIG', config);
  await writeFile(
    config,
    JSON.stringify({
      command: { shortcut: { template: 'LOCAL $ARGUMENTS' }, 'aw-explicit': { template: 'internal' } },
    }),
  );
  vi.spyOn(t.fake, 'nativeCommands').mockResolvedValue([
    host,
    { ...host, source: 'skill', name: 'skill-prompt' },
    { ...host, source: 'mcp', name: 'server-prompt' },
    ...['aw-explicit', 'init', 'review'].map((name) => ({ ...host, name })),
  ]);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await t.close();
});

it('T16/T21 未信任项目只查用户目录，局部失败不影响本地模板与普通消息，不泄露宿主错误内容', async () => {
  const { project, repo } = await addProject(t, { files: { '.opencode/commands/project.md': 'PROJECT_BODY' } });
  const { id } = (
    await t.call(openDevelopmentConversationOp, {
      projectId: project.id,
      agentId: DevelopmentRole.Build,
      kind: 'direct',
    })
  ).body;
  const query = async () => (await t.call(listAssistantCommandsOp, { id })).body;
  const native = vi.mocked(t.fake.nativeCommands);
  const before = await query();
  expect(native).not.toHaveBeenCalledWith(repo.path);
  expect(before.items.map((c) => c.name)).toEqual(['shortcut', 'shortcut']);
  await t.call(trustDevelopmentProjectOp, { projectId: project.id, trusted: true });
  const active = await query();
  expect(native).toHaveBeenCalledWith(repo.path);
  expect(active.items.map((c) => c.name)).toEqual(['shortcut', 'project', 'shortcut']);
  const original = active.items[0];
  if (!original) throw new Error('Missing command');
  const secret = 'SECRET_FIXTURE_COMMAND';
  native.mockRejectedValue(new AppError(ErrorCode.OpencodeRequestFailed, 'host error', { error: secret }));
  const partial = await query();
  expect(partial.failed).toEqual(['host']);
  expect(partial.items.map((c) => c.template)).toEqual(['PROJECT_BODY', 'LOCAL $ARGUMENTS']);
  const rejected = await t.call(sendAssistantMessageOp, {
    id,
    text: '/shortcut auto',
    context,
    command: { id: original.id, mode: 'native', arguments: 'auto' },
  });
  expect(rejected.status).toBe(502);
  expect(t.fake.prompts).toHaveLength(0);
  expect(JSON.stringify([partial, rejected.body, t.logs])).not.toContain(secret);
  const draft = partial.items[0];
  if (!draft) throw new Error('Missing local definition');
  const count = native.mock.calls.length;
  for (const command of [{ id: draft.id, arguments: 'ok' }, undefined]) {
    const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
    const response = await t.call(sendAssistantMessageOp, { id, text: '继续', context, ...(command && { command }) });
    expect(response.status).toBe(200);
    await idle;
  }
  expect(native).toHaveBeenCalledTimes(count);
  expect(t.fake.prompts.map((p) => p.command)).toEqual(['PROJECT_BODY\n\nok', undefined]);
  native.mockResolvedValue([host]);
  expect((await query()).failed).toEqual([]);
});

it('T18/T19 同名模板不能伪造原名权限，完全访问仍检查目录，宿主角色和模型变化均使旧版本失效', async () => {
  const { id } = (await t.call(createConversationOp, { permissionMode: 'full' })).body;
  const { items } = (await t.call(listAssistantCommandsOp, { id })).body;
  const [effective, local] = items;
  if (!effective || !local) throw new Error('Expected both definitions');
  const deny = async (key: string, args: string, code: ErrorCode = ErrorCode.AssistantCommandDenied) => {
    const sent = await t.call(sendAssistantMessageOp, {
      id,
      text: '测试',
      context,
      command: { id: key, arguments: args, mode: 'native', confirmedShell: true },
    });
    expect(sent.body).toMatchObject({ error: { code } });
  };
  await deny(local.id, '不允许伪造');
  const outside = join(t.dataDir, 'private.txt');
  await writeFile(outside, 'DENIED');
  for (const arg of [
    '@' + outside,
    '分别,@' + outside + '...',
    '请看@' + outside,
    'file:@' + outside,
    '@../private.txt',
    // 非 Git 会话中，和文件系统顶层目录同名的标识符不能当作装饰器放过。
    '@' + relative(parse(t.dataDir).root, t.dataDir).split(sep)[0],
    '@.',
    '@~/.config/private',
    '!`echo BAD > marker`',
  ])
    await deny(effective.id, arg);
  const native = vi.mocked(t.fake.nativeCommands);
  for (const field of [
    { agent: 'build' },
    { subtask: true },
    { model: 'fixture/new' },
    { template: 'OTHER $ARGUMENTS' },
  ]) {
    native.mockResolvedValue([{ ...host, ...field }]);
    await deny(effective.id, '', ErrorCode.AssistantCommandChanged);
  }
  expect(existsSync(join(t.app.services.assistant.filesDir(id), 'marker'))).toBe(false);
  expect(t.fake.prompts).toHaveLength(0);
});

it('T16 相同正文但模型或角色有差异时仍能选择本地模板，完整定义一致才标为本地来源', async () => {
  const { id } = (await t.call(createConversationOp, {})).body;
  const native = vi.mocked(t.fake.nativeCommands);
  const list = async () => (await t.call(listAssistantCommandsOp, { id })).body.items;
  for (const field of [{ agent: 'plan' }, { model: 'fixture/command' }, { subtask: true }]) {
    native.mockResolvedValue([{ ...host, template: 'LOCAL $ARGUMENTS', ...field }]);
    expect((await list()).map((c) => c.source)).toEqual(['opencode', 'user']);
  }
  native.mockResolvedValue([{ ...host, template: 'LOCAL $ARGUMENTS' }]);
  expect(await list()).toEqual([expect.objectContaining({ name: 'shortcut', source: 'user', native: true })]);
});

it('草稿与非工作区对话传入 projectId 时仅对已信任项目读取本地模板，不触发仓库宿主命令探测', async () => {
  const { project, repo } = await addProject(t, { files: { '.opencode/commands/draft-cmd.md': 'DRAFT_BODY' } });
  const native = vi.mocked(t.fake.nativeCommands);
  const before = (await t.call(listAssistantCommandsOp, { projectId: project.id })).body;
  expect(native).not.toHaveBeenCalledWith(repo.path);
  expect(before.items.map((c) => c.name)).not.toContain('draft-cmd');

  await t.call(trustDevelopmentProjectOp, { projectId: project.id, trusted: true });
  const after = (await t.call(listAssistantCommandsOp, { projectId: project.id })).body;
  expect(native).not.toHaveBeenCalledWith(repo.path);
  expect(after.items).toContainEqual(
    expect.objectContaining({ name: 'draft-cmd', source: 'project', template: 'DRAFT_BODY' }),
  );
  const projectCmd = after.items.find((c) => c.name === 'draft-cmd');
  expect(projectCmd?.native).toBeUndefined();

  const { id } = (await t.call(createConversationOp, { projectId: project.id })).body;
  const inChat = (await t.call(listAssistantCommandsOp, { id })).body;
  expect(native).not.toHaveBeenCalledWith(repo.path);
  const chatCmd = inChat.items.find((c) => c.name === 'draft-cmd');
  expect(chatCmd).toMatchObject({ source: 'project', template: 'DRAFT_BODY' });
  expect(chatCmd?.native).toBeUndefined();
  if (!chatCmd) throw new Error('Expected project template command');
  const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
  const sent = await t.call(sendAssistantMessageOp, {
    id,
    text: '/draft-cmd arg1',
    context,
    command: { id: chatCmd.id, arguments: 'arg1', mode: 'template' },
  });
  expect(sent.status).toBe(200);
  await idle;
  expect(t.fake.prompts.at(-1)?.command).toBe('DRAFT_BODY\n\narg1');
});
