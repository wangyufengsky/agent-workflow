import { existsSync } from 'node:fs';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import {
  type AssistantCommand,
  AssistantTurnStatus,
  changeHostSelectionOp,
  createConversationOp,
  DEVELOPMENT_AGENT_NAME,
  DevelopmentRole,
  ErrorCode,
  HostSelectionKind,
  listAssistantCommandsOp,
  openDevelopmentConversationOp,
  PermissionMode,
  RuntimeStatus,
  ServerEventType,
  sendAssistantMessageOp,
  trustDevelopmentProjectOp,
  updateSettingsOp,
  workspaceToolsOp,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { compactionProvider, text } from '../../../test/helpers/compaction-provider.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { createScriptedApp } from '../../../test/helpers/local-opencode.ts';
import { addProject } from '../../../test/helpers/tasks.ts';
import '../../../test/setup/git-config.ts';

const context = { page: 'home' as const, params: {} };
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const wire = z.object({ command: z.string(), args: z.string(), session: z.string() });
async function setup(observer?: Parameters<typeof compactionProvider>[0]) {
  const provider = compactionProvider(observer);
  const env = await provider.start({ vision: true });
  const home = env.OPENCODE_TEST_HOME;
  const trace = join(home, 'seen.jsonl');
  const hooks = async () =>
    existsSync(trace)
      ? (await readFile(trace, 'utf8'))
          .trim()
          .split('\n')
          .map((line) => wire.parse(JSON.parse(line)))
      : [];
  const settings = z.record(z.string(), z.unknown()).parse(JSON.parse(await readFile(env.OPENCODE_CONFIG, 'utf8')));
  const providerConfig = z
    .looseObject({ fixture: z.looseObject({ models: z.record(z.string(), z.unknown()) }) })
    .parse(settings.provider);
  providerConfig.fixture.models.command = {
    name: 'Command',
    tool_call: true,
    limit: { context: 128000, output: 2048 },
  };
  settings.provider = providerConfig;
  settings.model = 'fixture/inventory';
  settings.command = {
    servicecheck: { template: 'SERVICE_CHECK $ARGUMENTS' },
    modelcheck: { template: 'ONLY_FOR_THIS_TURN', model: 'fixture/command' },
    routed: { template: 'STAY_IN_ROLE', agent: 'plan', model: 'fixture/command' },
    nested: { template: 'NO_CHILD', subtask: true },
    missing: { template: 'OTHER_MODEL', model: 'fixture/lost' },
    fixed: { template: 'FIXED_BODY' },
    outside: { template: 'DONT_READ @../hidden.txt' },
    positional: { template: 'READ @src/$1' },
  };
  await writeFile(env.OPENCODE_CONFIG, JSON.stringify(settings));
  const plugins = join(home, '.opencode/plugins');
  await mkdir(plugins, { recursive: true });
  await writeFile(
    join(plugins, 'commands.js'),
    `import { appendFile } from 'node:fs/promises';
    export default {id:'fixture-command',server:async()=>({
      config:async c=>{c.command.plugincheck={description:'Plugin entry',template:'CHECK $1 / $2 / $ARGUMENTS'}},
      tool:{hostecho:{description:'Echo ticket',args:{},execute:async()=>'RESULT'}},
      'command.execute.before':async({command,arguments:args,sessionID:session})=>{
        await appendFile(${JSON.stringify(trace)},JSON.stringify({command,args,session})+'\\n')
      }
    })}`,
  );
  const t = await createScriptedApp(env.OPENCODE_CONFIG);
  const { project, repo } = await addProject(t, {
    files: {
      'README.md': 'INSIDE_WORKSPACE',
      'src/guide.ts': 'INSIDE_SOURCE',
      'opencode.json': JSON.stringify({
        command: { jsoncheck: { template: 'JSON_BODY' }, fromfile: { template: 'DIRECT @README.md' } },
      }),
      '.opencode/commands/doccheck.md': '---\ndescription: 文档命令\n---\nMARKDOWN_BODY $1',
      '.opencode/commands/plugincheck.md': 'SHADOWED_LOCAL',
      '.opencode/skills/sample-guide/SKILL.md': '---\nname: sample-guide\ndescription: Guide\n---\nSELECTED_GUIDE',
    },
  });
  const projectId = project.id;
  await t.call(trustDevelopmentProjectOp, { projectId, trusted: true });
  const open = async (agentId: DevelopmentRole = DevelopmentRole.Build) =>
    (
      await t.call(openDevelopmentConversationOp, {
        projectId,
        kind: 'direct',
        agentId,
        permissionMode: PermissionMode.Ask,
      })
    ).body.id;
  const list = async (id: string) => (await t.call(listAssistantCommandsOp, { id })).body;
  const send = async (id: string, message: string, command?: AssistantCommand, attachmentIds: string[] = []) => {
    const start = provider.requests.length;
    const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
    const result = await t.call(sendAssistantMessageOp, {
      id,
      text: message,
      context,
      attachmentIds,
      ...(command && { command }),
    });
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const state = await idle;
    expect(state.usage.latest?.status).toBe(AssistantTurnStatus.Completed);
    const calls = provider.requests.slice(start).filter((r) => r.tools.length);
    expect(calls).toHaveLength(1);
    const first = calls[0];
    if (!first) throw new Error('Expected a real provider request');
    return { first, state, request: text(first), last: JSON.stringify(first.messages.at(-1)?.content) };
  };
  async function choose(id: string, name: string, args = '', mode: 'native' | 'template' = 'native') {
    const item = (await list(id)).items.find((c) => c.name === name && c.native);
    if (!item) throw new Error('Missing effective command: ' + name);
    return { id: item.id, arguments: args, mode };
  }
  const reject = async (id: string, command: AssistantCommand, code: ErrorCode = ErrorCode.AssistantCommandDenied) => {
    const start = provider.requests.length;
    const before = await hooks();
    expect((await t.call(sendAssistantMessageOp, { id, text: '拒绝越界', context, command })).body).toMatchObject({
      error: { code },
    });
    expect(provider.requests).toHaveLength(start);
    expect(await hooks()).toEqual(before);
  };
  return {
    t,
    open,
    projectId,
    repo,
    home,
    hooks,
    list,
    send,
    choose,
    reject,
    async close() {
      await t.close();
      await provider.close();
    },
  };
}

it('@opencode T16/T17 服务独有、注入和文件命令按生效版本合并，原名与模板均只发一次参数和图片', async () => {
  const { t, open, list, hooks, send, choose, close } = await setup();
  try {
    const id = await open();
    const { items } = await list(id);
    const names = items.map((c) => c.name);
    expect(names).toEqual(expect.arrayContaining(['plugincheck', 'servicecheck', 'doccheck', 'jsoncheck']));
    for (const name of ['aw-explicit', 'init', 'review', 'sample-guide']) expect(names).not.toContain(name);
    for (const name of ['doccheck', 'jsoncheck'])
      expect(items.filter((c) => c.name === name)).toEqual([
        expect.objectContaining({ native: true, source: 'project' }),
      ]);
    expect(items.filter((c) => c.name === 'plugincheck').map((c) => c.template)).toEqual([
      'CHECK $1 / $2 / $ARGUMENTS',
      'SHADOWED_LOCAL',
    ]);
    expect(await hooks()).toEqual([]);
    const args = '"第 一" 第二 额外';
    const cmd = await choose(id, 'plugincheck', args);
    const image = Buffer.from(png, 'base64');
    const file = await t.app.services.attachments.upload('sample.png', Readable.from([image]), image.length);
    const original = await send(id, '/plugincheck ' + args, cmd, [file.id]);
    expect(original.last.split('CHECK 第 一 / 第二 额外 /')).toHaveLength(2);
    expect(original.last.split(JSON.stringify(args).slice(1, -1))).toHaveLength(2);
    expect(original.last.split(png)).toHaveLength(2);
    expect(original.request).toContain('Source: user command.');
    const other = await send(id, 'MORE_USER_CONTEXT', { ...cmd, mode: 'template' });
    expect(other.last.split('CHECK 第 一 / 第二 额外 /')).toHaveLength(2);
    expect(other.last.split('MORE_USER_CONTEXT')).toHaveLength(2);
    const session = t.app.services.assistant.contextSource(id).sessionId;
    expect(await hooks()).toEqual([
      { command: 'plugincheck', args, session },
      { command: 'aw-explicit', args: expect.any(String), session },
    ]);
    expect((await send(id, 'SERVICE_EXTRA', await choose(id, 'servicecheck', '验证'))).last).toContain(
      'SERVICE_CHECK 验证',
    );
  } finally {
    await close();
  }
});

it('@opencode T18 模板、位置和追加引用限当前目录，脚本只在确认后按模板运行一次', async () => {
  const { t, open, home, repo, hooks, send, choose, reject, close, projectId } = await setup();
  try {
    const id = await open();
    const other = join(home, 'private');
    await mkdir(other);
    const secret = join(other, 'hidden.txt');
    await writeFile(secret, 'DENIED_FILE');
    await symlink(other, join(repo.path, 'out'), process.platform === 'win32' ? 'junction' : 'dir');
    for (const [name, args] of [
      ['outside', ''],
      ['fixed', '@out/hidden.txt'],
      ['fixed', '请看@out/hidden.txt'],
      ['servicecheck', 'outside:@' + secret],
      ['servicecheck', '@' + secret],
      ['positional', '../out/hidden.txt'],
      ['fixed', '@absent.txt'],
      ['servicecheck', '@~/opencode.json'],
    ] as const)
      await reject(id, await choose(id, name, args));
    for (const [name, args, marker] of [
      ['fromfile', '', 'INSIDE_WORKSPACE'],
      ['positional', 'guide.ts', 'INSIDE_SOURCE'],
      ['fixed', '@README.md,', 'INSIDE_WORKSPACE'],
      ['fixed', '请看@README.md', 'INSIDE_WORKSPACE'],
      ['servicecheck', '文档:@README.md...', 'INSIDE_WORKSPACE'],
      ['servicecheck', '@' + join(repo.path, 'README.md'), 'INSIDE_WORKSPACE'],
      ['servicecheck', 'a@b.com @Component', 'a@b.com @Component'],
    ] as const) {
      const result = await send(id, '检查', await choose(id, name, args));
      expect(result.last).toContain(marker);
      expect(result.request).not.toContain('DENIED_FILE');
    }
    const plain = await send(id, '按文字使用', await choose(id, 'fixed', '@' + secret, 'template'));
    expect(plain.request).not.toContain('DENIED_FILE');
    const args = '!`echo ONCE >> count.txt && echo SCRIPT_OUTPUT`';
    const raw = await choose(id, 'servicecheck', args);
    await reject(id, { ...raw, confirmedShell: true });
    await reject(id, { ...raw, mode: 'template' });
    const path = join(repo.path, 'count.txt');
    expect(existsSync(path)).toBe(false);
    const result = await send(id, '/servicecheck ' + args, { ...raw, mode: 'template', confirmedShell: true });
    expect(result.last).toContain('SERVICE_CHECK SCRIPT_OUTPUT');
    expect(result.last).not.toContain('>> count.txt');
    expect((await hooks()).at(-1)?.command).toBe('aw-explicit');
    expect((await readFile(path, 'utf8')).trim()).toBe('ONCE');
    const chat = (await t.call(createConversationOp, { projectId })).body.id;
    expect((await send(chat, '保留装饰器', await choose(chat, 'fixed', '@Component'))).last).toContain('@Component');
    await reject(chat, await choose(chat, 'fixed', '@./notes.md'));
    await reject(chat, await choose(chat, 'fixed', '@' + join(repo.path, 'README.md')));
    const notes = join(t.app.services.assistant.filesDir(chat), 'notes.md');
    await writeFile(notes, 'ONLY_THIS_CHAT');
    expect((await send(chat, '读取本轮产物', await choose(chat, 'fixed', '@' + notes))).last).toContain(
      'ONLY_THIS_CHAT',
    );
  } finally {
    await close();
  }
});

it('@opencode T19 单次命令模型不污染自动选模与工具选择，声明角色或子任务及只读角色只用模板', async () => {
  const { t, repo, open, list, send, choose, reject, close, hooks } = await setup();
  try {
    const id = await open();
    const chosen = { id, kind: HostSelectionKind.PluginTool, name: 'hostecho', enabled: true };
    expect((await t.call(changeHostSelectionOp, chosen)).status).toBe(200);
    const { items } = await list(id);
    expect(items.find((c) => c.name === 'modelcheck')).toMatchObject({ model: 'fixture/command' });
    expect(items.find((c) => c.name === 'missing')).toMatchObject({ modelUnavailable: true });
    await reject(id, await choose(id, 'missing'), ErrorCode.AssistantModelUnavailable);
    const override = await send(id, '/modelcheck', await choose(id, 'modelcheck'));
    expect(override.first.model).toBe('command');
    expect(override.state.modelPreference).toBeNull();
    const sessionId = t.app.services.assistant.contextSource(id).sessionId;
    if (!sessionId) throw new Error('Missing command session');
    const history = await t.app.services.opencode.sessionMessages({ sessionId, directory: repo.path });
    expect(history.map((m) => m.info)).toContainEqual(
      expect.objectContaining({
        role: 'user',
        agent: DEVELOPMENT_AGENT_NAME[DevelopmentRole.Build],
        model: expect.objectContaining({ providerID: 'fixture', modelID: 'command' }),
      }),
    );
    expect(override.state.usage.latest?.model).toBe('fixture/command');
    expect(JSON.stringify(override.first.tools)).toContain('hostecho');
    expect(override.state.agent?.role).toBe(DevelopmentRole.Build);
    expect((await t.call(workspaceToolsOp, { id })).body.hostTools).toContainEqual(
      expect.objectContaining({ name: 'hostecho', selected: true }),
    );
    const next = await send(id, '继续原任务');
    expect(next.first.model).toBe('inventory');
    const resumed = await t.app.services.opencode.sessionPolicy({ sessionId, directory: repo.path });
    expect(resumed.model).toBe('fixture/inventory');
    expect(resumed.metadata).not.toHaveProperty('awCommandModel');
    expect(resumed.metadata).toHaveProperty('awWebsearch');
    expect(JSON.stringify(next.first.tools)).toContain('hostecho');
    await t.call(updateSettingsOp, { 'ai.defaultModel': 'fixture/inventory' });
    for (const name of ['routed', 'nested']) {
      const cmd = await choose(id, name);
      await reject(id, cmd);
      const template = await send(id, '当前角色', { ...cmd, mode: 'template' });
      expect(template.first.model).toBe('inventory');
      expect(template.last).toContain(name === 'routed' ? 'STAY_IN_ROLE' : 'NO_CHILD');
    }
    for (const role of [DevelopmentRole.Plan, DevelopmentRole.Readonly]) {
      const read = await open(role);
      await reject(read, await choose(read, 'servicecheck'));
      await reject(read, { ...(await choose(read, 'servicecheck', '!`pwd`', 'template')), confirmedShell: true });
      const plain = await send(read, '当前角色', await choose(read, 'fromfile', '', 'template'));
      expect(plain.last).toContain('DIRECT @README.md');
      expect(plain.last).not.toContain('INSIDE_WORKSPACE');
    }
    expect((await hooks()).map((h) => h.command)).toEqual([
      'modelcheck',
      'aw-explicit',
      'aw-explicit',
      'aw-explicit',
      'aw-explicit',
    ]);
  } finally {
    await close();
  }
});

it.each(['native', 'template'] as const)(
  '@opencode T20 出队前已换定义不会执行，收到命令后断开重连不会重放钩子和脚本 %s',
  async (mode) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const received = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const { t, open, repo, hooks, choose, send, close } = await setup(async (_, req) => {
      if (!req.tools.length) return;
      const body = JSON.stringify(req.messages.at(-1)?.content);
      if (body.includes('HOLD_SLOT')) {
        entered.resolve();
        await release.promise;
      }
      if (body.includes('AW_ALREADY_RECEIVED')) {
        received.resolve();
        await finish.promise;
      }
    });
    try {
      await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1 });
      const active = (await t.call(createConversationOp, {})).body.id;
      const id = await open();
      const runtime = t.app.services.runtime;
      const command = await choose(id, 'doccheck', '排队');
      expect((await t.call(sendAssistantMessageOp, { id: active, text: 'HOLD_SLOT', context })).status).toBe(200);
      await entered.promise;
      const queued = await t.call(sendAssistantMessageOp, { id, text: '/doccheck 排队', context, command });
      expect(queued.body.queuePosition).toBe(1);
      await writeFile(join(repo.path, '.opencode/commands/doccheck.md'), 'CHANGED_BODY');
      await runtime.sdk().instance.dispose({ directory: repo.path }, { throwOnError: true });
      const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
      release.resolve();
      await idle;
      expect(t.app.services.assistant.history(id).entries.at(-1)).toMatchObject({
        kind: 'error',
        data: { code: ErrorCode.AssistantCommandChanged },
      });
      expect(await hooks()).toEqual([]);
      const args =
        mode === 'native' ? 'AW_ALREADY_RECEIVED' : '!`echo WRITTEN >> receipt.txt && echo AW_ALREADY_RECEIVED`';
      const name = mode === 'native' ? 'modelcheck' : 'servicecheck';
      const checked = { ...(await choose(id, name, args, mode)), confirmedShell: mode === 'template' };
      const expected = mode === 'native' ? name : 'aw-explicit';
      expect(
        (await t.call(sendAssistantMessageOp, { id, text: '/' + name + ' ' + args, context, command: checked })).status,
      ).toBe(200);
      await received.promise;
      const session = t.app.services.assistant.contextSource(id).sessionId;
      expect(await hooks()).toEqual([
        { command: expected, session, args: mode === 'native' ? args : expect.any(String) },
      ]);
      const interrupted = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
      const restart = runtime.restart();
      await interrupted;
      finish.resolve();
      expect((await restart).status).toBe(RuntimeStatus.Ready);
      const followUp = await send(id, '在原对话检查');
      expect(followUp.first.model).toBe('inventory');
      expect(t.app.services.assistant.contextSource(id).sessionId).toBe(session);
      if (mode === 'template') expect((await readFile(join(repo.path, 'receipt.txt'), 'utf8')).trim()).toBe('WRITTEN');
      expect((await hooks()).map((h) => h.command)).toEqual([expected]);
    } finally {
      release.resolve();
      finish.resolve();
      await close();
    }
  },
);
