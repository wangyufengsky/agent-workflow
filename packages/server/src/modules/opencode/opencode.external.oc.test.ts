import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SkillName } from '@aw/builtin';
import {
  AssistantPage,
  AssistantTurnStatus,
  AttemptKind,
  AttemptStatus,
  askKnowledgeOp,
  createConversationOp,
  DEFAULT_OPENCODE_CONNECTION,
  getAssistantContextOp,
  getAttemptContextOp,
  getOpencodeConnectionOp,
  MCP_APP_TOOLS,
  MCP_ASSISTANT_TOOL_PREFIX,
  MCP_SERVER_NAME,
  MCP_TOOL_PREFIX,
  McpToolName,
  OPENCODE_AGENT_NAME,
  OpencodeIssue,
  OpencodeMode,
  RuntimeStatus,
  ServerEventType,
  SessionAgent,
  sendAssistantMessageOp,
  setOpencodeConnectionOp,
  setOpencodeHeadersOp,
  updateSettingsOp,
} from '@aw/shared';
import { createOpencodeClient } from '@opencode-ai/sdk/v2';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { testCipher } from '../../../test/helpers/cipher.ts';
import { compactionProvider } from '../../../test/helpers/compaction-provider.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { isolatedHome, startService } from '../../../test/helpers/local-opencode.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

const names = (tools: unknown[]) =>
  z
    .array(z.object({ function: z.object({ name: z.string() }) }))
    .parse(tools)
    .map((tool) => tool.function.name)
    .sort();
const model = { providerID: 'fixture', modelID: 'inventory' };

async function ask(t: TestApp, id: string, text: string) {
  const done = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy, 30000);
  const result = await t.call(sendAssistantMessageOp, { id, context: { page: AssistantPage.Home, params: {} }, text });
  expect(result.status).toBe(200);
  expect((await done).usage.latest?.status).toBe(AssistantTurnStatus.Completed);
}

it.each([
  { scenario: '默认账号直接连接', preset: true },
  { scenario: '预设被拒后重启仍等待手动输入', preset: false },
])('@opencode 本机服务认证 · $scenario', async ({ preset }) => {
  const provider = compactionProvider();
  const fixture = await provider.start();
  const home = await realpath(fixture.OPENCODE_TEST_HOME);
  const env = isolatedHome(fixture, home);
  const password = preset ? '123456' : randomUUID();
  const service = await startService(
    { ...env, OPENCODE_SERVER_USERNAME: 'opencode', OPENCODE_SERVER_PASSWORD: password },
    home,
  );
  // 只在本测试进程内把默认地址指向刚创建的随机端口，绝不接触用户的 4096 服务。
  const previousPort = DEFAULT_OPENCODE_CONNECTION.port;
  DEFAULT_OPENCODE_CONNECTION.port = service.port;
  const start = async (dataDir?: string) =>
    createTestApp({
      ...(dataDir && { dataDir }),
      realOpencode: true,
      cipher: testCipher,
      env,
      configEnv: { AW_DESKTOP_EXECUTABLE: process.execPath },
    });
  const prefs = { ...DEFAULT_OPENCODE_CONNECTION, autoLaunch: false };
  const denied = { status: RuntimeStatus.Crashed, issue: OpencodeIssue.Unauthorized, external: true };
  const ready = { status: RuntimeStatus.Ready, external: true, url: service.address };
  let t: TestApp | undefined;
  try {
    t = await start();
    await t.call(setOpencodeConnectionOp, prefs);
    await t.app.start(t.port);
    if (preset) {
      expect(await t.app.services.runtime.snapshot()).toMatchObject(ready);
      expect((await t.call(getOpencodeConnectionOp, {})).body).toEqual({
        ...prefs,
        hasPassword: false,
        allowDefaultPassword: true,
      });
      expect(await t.app.services.runtime.restart()).toMatchObject(ready);
    } else {
      expect(await t.app.services.runtime.snapshot()).toMatchObject(denied);
      const dataDir = t.dataDir;
      await t.close();
      t = await start(dataDir);
      expect((await t.call(getOpencodeConnectionOp, {})).body).toEqual({ ...prefs, hasPassword: false });
      await t.app.start(t.port);
      expect(await t.app.services.runtime.snapshot()).toMatchObject(denied);
      expect((await t.call(setOpencodeConnectionOp, { ...prefs, password })).body).toEqual({
        ...prefs,
        hasPassword: true,
      });
      expect(await t.app.services.runtime.snapshot()).toMatchObject(ready);
    }
    expect(t.app.services.runtime.processId()).toBeUndefined();
    expect((await t.app.services.opencode.listModels()).available).toContainEqual(
      expect.objectContaining({ providerId: 'fixture', modelId: 'inventory' }),
    );
    const encoded = Buffer.from(`opencode:${password}`).toString('base64');
    expect(JSON.stringify(t.logs)).not.toContain(encoded);
    await t.call(setOpencodeConnectionOp, { ...prefs, password: null });
    expect(await t.app.services.runtime.snapshot()).toMatchObject(denied);
  } finally {
    DEFAULT_OPENCODE_CONNECTION.port = previousPort;
    await t?.close();
    await service.stop();
    await provider.close();
  }
});

it('@opencode 仅事件流断开后，重连原会话可以继续调用工具，正常释放后不接管他人的同名服务', async () => {
  const provider = compactionProvider();
  const fixture = await provider.start();
  const home = await realpath(fixture.OPENCODE_TEST_HOME);
  const env = isolatedHome(fixture, home);
  const service = await startService(env, home);
  const client = createOpencodeClient({ baseUrl: service.address, throwOnError: true });
  const t = await createTestApp({ realOpencode: true, env, configEnv: { AW_DESKTOP_EXECUTABLE: process.execPath } });
  const { runtime, opencode, assistant } = t.app.services;
  // 只切断这次订阅，保留真实的 OpenCode 进程、目录实例和其他 HTTP 连接。
  const drop = new AbortController();
  const send = globalThis.fetch;
  const stream = vi.spyOn(globalThis, 'fetch').mockImplementation((input, options) => {
    if (input instanceof Request && input.url === `${service.address}/global/event`) {
      return send(input, { ...options, signal: AbortSignal.any([input.signal, drop.signal]) });
    }
    return send(input, options);
  });
  try {
    await t.call(setOpencodeConnectionOp, { ...DEFAULT_OPENCODE_CONNECTION, port: service.port, autoLaunch: false });
    await t.call(updateSettingsOp, { 'ai.defaultModel': 'fixture/inventory' });
    await t.app.start(t.port);
    const { id } = (await t.call(createConversationOp, {})).body;
    await ask(t, id, 'first turn');
    const { directory, sessionId } = assistant.contextSource(id);
    const lost = waitForEvent(t.app.events, ServerEventType.RuntimeUpdated, (r) => r.status === RuntimeStatus.Crashed);
    stream.mockRestore();
    drop.abort();
    expect(await lost).toMatchObject({ issue: OpencodeIssue.Disconnected });
    expect(await runtime.restart()).toMatchObject({ status: RuntimeStatus.Ready, url: service.address });
    expect((await opencode.mcpStatus(directory))[MCP_SERVER_NAME]?.status).toBe('connected');
    provider.inventory.push({
      name: MCP_ASSISTANT_TOOL_PREFIX + MCP_APP_TOOLS,
      args: { action: 'describe', query: SkillName.TaskRequirement },
    });
    await ask(t, id, 'load the guide after reconnecting');
    expect(assistant.contextSource(id).sessionId).toBe(sessionId);
    expect(JSON.stringify(provider.requests.at(-1)?.messages)).toContain('# Writing the requirement');

    // 正常重连时旧登记已经停用。此后原目录里新增的同名活动服务不属于 AW。
    await runtime.restart();
    await client.mcp.add({
      directory,
      name: MCP_SERVER_NAME,
      config: { type: 'remote', url: t.mcpUrl, oauth: false, headers: { Authorization: `Bearer ${t.app.mcpToken}` } },
    });
    await expect(opencode.mcpStatus(directory)).rejects.toMatchObject({ details: { issue: OpencodeIssue.Conflict } });
    expect((await client.mcp.status({ directory }, { throwOnError: true })).data[MCP_SERVER_NAME]?.status).toBe(
      'connected',
    );
  } finally {
    stream.mockRestore();
    await t.close();
    await service.stop();
    await provider.close();
  }
});

it('@opencode 复用有认证的服务，保留原插件与会话，AW 重连后继续使用两组工具', async () => {
  const seen: Array<{ host: unknown; aw: unknown }> = [];
  const inFlight = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const marker = randomUUID();
  const provider = compactionProvider(async (req, request) => {
    seen.push({ host: req.headers['x-host'], aw: req.headers['x-aw'] });
    if (JSON.stringify(request.messages.at(-1)?.content ?? '').includes(marker)) {
      inFlight.resolve();
      await release.promise;
    }
  });
  const fixture = await provider.start();
  const home = await realpath(fixture.OPENCODE_TEST_HOME);
  const directory = await mkdtemp(join(tmpdir(), 'original-'));
  const password = randomUUID();
  const env = {
    ...isolatedHome(fixture, home),
    OPENCODE_SERVER_PASSWORD: password,
    OPENCODE_SERVER_USERNAME: 'local-user',
    OPENCODE_DISABLE_EXTERNAL_SKILLS: '0',
  };
  const ownSkill = join(home, '.agents', 'skills', 'original-guide');
  await mkdir(ownSkill, { recursive: true });
  await writeFile(
    join(ownSkill, 'SKILL.md'),
    '---\nname: original-guide\ndescription: Existing guide\n---\nOriginal guide',
  );
  const plugins = join(home, '.opencode', 'plugins');
  await mkdir(plugins, { recursive: true });
  const file = join(plugins, 'original.js');
  const plugin =
    "export default {id:'original',server:async()=>({'chat.headers':async(_,out)=>{out.headers['x-host']='present'}})}";
  await writeFile(file, plugin);
  const service = await startService(env, directory);
  const client = createOpencodeClient({
    baseUrl: service.address,
    headers: {
      Authorization: `Basic ${Buffer.from(`local-user:${password}`).toString('base64')}`,
    },
  });
  const options = { throwOnError: true } as const;
  const prefs = { ...DEFAULT_OPENCODE_CONNECTION, port: service.port, username: 'local-user' };
  const start = async (dataDir?: string) =>
    createTestApp({
      ...(dataDir && { dataDir }),
      realOpencode: true,
      cipher: testCipher,
      env: {
        ...isolatedHome(fixture, home),
        OPENCODE_DB: join(home, 'managed.db'),
        XDG_DATA_HOME: join(home, 'managed-data'),
      },
      configEnv: { AW_DESKTOP_EXECUTABLE: process.execPath, AW_DESKTOP_ENTRY: join(home, 'desktop.mjs') },
    });
  let t: TestApp | undefined;
  try {
    const { data: original } = await client.session.create({ directory, title: 'original' }, options);
    const nativeTurn = async (directory: string, sessionID: string, text = 'native') => {
      const { data } = await client.session.prompt(
        {
          directory,
          sessionID,
          model,
          agent: 'build',
          parts: [{ type: 'text', text }],
        },
        options,
      );
      expect(data.info.error).toBeUndefined();
      expect(data.parts).toContainEqual(expect.objectContaining({ type: 'text', text: 'ok' }));
      expect(seen.at(-1)).toEqual({ host: 'present', aw: undefined });
      const sent = provider.requests.findLast((r) => r.model === 'inventory' && r.tools.length > 0);
      expect(JSON.stringify(sent?.tools)).not.toContain(MCP_TOOL_PREFIX);
      expect(JSON.stringify(sent?.tools)).not.toContain(MCP_ASSISTANT_TOOL_PREFIX);
      expect(JSON.stringify(sent?.messages)).not.toContain(SkillName.OfflineNetwork);
      expect(JSON.stringify(sent?.messages)).toContain('<name>original-guide</name>');
    };
    await nativeTurn(directory, original.id);
    // OpenCode 初次读取自身配置时可能补上 $schema。以原生会话就绪后的文件为基准。
    const config = await readFile(fixture.OPENCODE_CONFIG, 'utf8');
    t = await start();
    expect((await t.call(setOpencodeConnectionOp, prefs)).status).toBe(200);
    await t.call(updateSettingsOp, { 'ai.defaultModel': 'fixture/inventory' });
    await t.call(setOpencodeHeadersOp, {
      items: [
        { name: 'X-AW', value: 'private', secret: true },
        { name: 'X-Host', value: 'aw-value', secret: false },
      ],
    });
    await t.app.start(t.port);
    expect(await t.app.services.runtime.snapshot()).toMatchObject({
      status: RuntimeStatus.Crashed,
      issue: OpencodeIssue.Unauthorized,
    });
    expect(t.app.services.runtime.processId()).toBeUndefined();
    expect((await t.call(setOpencodeConnectionOp, { ...prefs, password })).status).toBe(200);
    expect(await t.app.services.runtime.snapshot()).toMatchObject({
      status: RuntimeStatus.Ready,
      external: true,
      url: service.address,
    });
    expect((await t.call(getOpencodeConnectionOp, {})).body).toEqual({ ...prefs, hasPassword: true });
    expect(t.app.services.runtime.processId()).toBeUndefined();
    // 旧目录已初始化，缺少桥接时必须保留宿主缓存和原生会话。
    await expect(
      t.app.services.opencode.createSession({
        directory,
        agent: OPENCODE_AGENT_NAME[SessionAgent.Executor],
        title: 'requires bridge',
        permission: [],
      }),
    ).rejects.toMatchObject({ details: { issue: OpencodeIssue.PluginMissing } });
    // 项目自带同名命令时不覆盖模板，也不要把它当成首次安装缺少插件。
    const collision = await mkdtemp(join(tmpdir(), 'custom-command-'));
    const custom = { template: 'project-owned' };
    await writeFile(join(collision, 'opencode.json'), JSON.stringify({ command: { 'aw-explicit': custom } }));
    await expect(t.app.services.opencode.mcpStatus(collision)).rejects.toMatchObject({
      details: { issue: OpencodeIssue.Conflict },
    });
    expect((await client.config.get({ directory: collision }, options)).data.command?.['aw-explicit']).toMatchObject(
      custom,
    );
    // OpenCode 会把工具名中的点转成下划线，同前缀通配符也不能覆盖用户服务。
    const nested = await mkdtemp(join(tmpdir(), 'existing-prefix-'));
    const mcp = { 'agent-workflow-app.extra': { type: 'local', command: ['unused'], enabled: false } };
    await writeFile(join(nested, 'opencode.json'), JSON.stringify({ mcp }));
    await expect(t.app.services.opencode.mcpStatus(nested)).rejects.toMatchObject({
      details: { issue: OpencodeIssue.Conflict },
    });
    const originalConfig = (await client.config.get({ directory: nested }, options)).data;
    expect(originalConfig.mcp).toMatchObject(mcp);
    expect(originalConfig.permission ?? {}).not.toHaveProperty('agent-workflow-app_*');
    // 其他客户动态登记后主动关闭的同名 MCP 也属于原宿主，不能借重连之名启用。
    const occupied = await mkdtemp(join(tmpdir(), 'occupied-'));
    const ref = { directory: occupied, name: MCP_SERVER_NAME };
    await client.mcp.add(
      {
        ...ref,
        config: { type: 'remote', url: t.mcpUrl, oauth: false, headers: { Authorization: `Bearer ${t.app.mcpToken}` } },
      },
      options,
    );
    await client.mcp.disconnect(ref, options);
    await expect(t.app.services.opencode.mcpStatus(occupied)).rejects.toMatchObject({
      details: { issue: OpencodeIssue.Conflict },
    });
    expect((await client.mcp.status({ directory: occupied }, options)).data[MCP_SERVER_NAME]?.status).toBe('disabled');
    const { id } = (await t.call(createConversationOp, {})).body;
    provider.inventory.push({
      name: MCP_ASSISTANT_TOOL_PREFIX + MCP_APP_TOOLS,
      args: { action: 'describe', query: SkillName.TaskRequirement },
    });
    await ask(t, id, 'load the requirement guide');
    expect(JSON.stringify(provider.requests.at(-1)?.messages)).toContain('# Writing the requirement');
    const externalTools = names(provider.requests.at(-1)?.tools ?? []);
    expect(externalTools).toContain(MCP_ASSISTANT_TOOL_PREFIX + MCP_APP_TOOLS);
    expect(seen.at(-1)).toEqual({ host: 'present', aw: 'private' });
    expect((await t.call(getAssistantContextOp, { id })).body.budget?.toolSizes).toBeDefined();
    const { directory: shared, sessionId } = t.app.services.assistant.contextSource(id);
    const active = join(home, '.opencode', 'agent-workflow', 'active.json');
    const binding = await readFile(active, 'utf8');
    const settings = await t.call(setOpencodeConnectionOp, { ...prefs, autoLaunch: false });
    expect(settings.body).toMatchObject({ autoLaunch: false, hasPassword: true });
    expect(await readFile(active, 'utf8')).toBe(binding);
    expect((await client.mcp.status({ directory: shared }, options)).data[MCP_SERVER_NAME]?.status).toBe('connected');
    const executor = async (app: TestApp) => {
      const agent = OPENCODE_AGENT_NAME[SessionAgent.Executor];
      const sessionId = await app.app.services.opencode.createSession({
        directory: shared,
        agent,
        permission: [],
        title: 'skill',
      });
      provider.inventory.push({ name: 'skill', args: { name: SkillName.OfflineNetwork } });
      await app.app.services.opencode.promptDocument({
        sessionId,
        agent,
        directory: shared,
        text: 'load the offline guide',
        model: { providerId: model.providerID, modelId: model.modelID },
      });
      const result = provider.requests.at(-1);
      expect(JSON.stringify(result?.messages)).toContain('# Working without the internet');
      expect(JSON.stringify(result?.messages)).not.toContain('<name>original-guide</name>');
      const tools = names(result?.tools ?? []);
      expect(tools).toContain('skill');
      expect(tools.some((name) => name.startsWith(MCP_ASSISTANT_TOOL_PREFIX))).toBe(false);
      return tools;
    };
    const executorTools = await executor(t);
    const text = Promise.withResolvers<void>();
    let output = '';
    const pty = await t.app.services.opencode.createTerminal({
      directory: shared,
      onData(chunk) {
        output += chunk;
        if (output.includes('AW_CONNECTED')) text.resolve();
      },
      onExit: () => text.reject(new Error('terminal closed')),
    });
    try {
      pty.write("printf 'AW_%s\\n' CONNECTED\r");
      await text.promise;
    } finally {
      await pty.close();
    }
    const other = (await client.session.create({ directory: shared, title: 'ordinary' }, options)).data;
    const nativeEvents: string[] = [];
    const off = t.app.services.opencode.subscribe((event) => {
      if ('sessionId' in event && event.sessionId === other.id) nativeEvents.push(event.type);
    });
    await nativeTurn(shared, other.id);
    off();
    expect(nativeEvents).toEqual([]);
    const { project } = await addProject(t);
    const completed = waitForEvent(
      t.app.events,
      ServerEventType.AttemptUpdated,
      ({ attempt }) => attempt.kind === AttemptKind.Research && attempt.endedAt !== null,
      30000,
    );
    provider.inventory.push({
      name: MCP_TOOL_PREFIX + McpToolName.SubmitAnswer,
      args: { answer: '已核查', citations: [] },
    });
    expect(
      (
        await t.call(askKnowledgeOp, {
          projectId: project.id,
          question: '核查项目',
          sources: { code: true, docs: true, database: false, web: false },
        })
      ).status,
    ).toBe(201);
    const { attempt } = await completed;
    expect(attempt.status).toBe(AttemptStatus.Succeeded);
    expect((await t.call(getAttemptContextOp, { id: attempt.id })).body.budget?.toolSizes).toBeDefined();
    const ownPty = await client.pty.create({ directory: shared, cwd: shared }, options);
    const terminalExit = Promise.withResolvers<number | null>();
    await t.app.services.opencode.createTerminal({ directory: shared, onData() {}, onExit: terminalExit.resolve });
    expect((await client.pty.list({ directory: shared }, options)).data).toHaveLength(2);
    const dataDir = t.dataDir;
    // 原生请求已到达模型，直到 AW 完全退出才允许它返回。不能中断同目录的其他用户。
    const pending = nativeTurn(shared, other.id, marker);
    try {
      await Promise.race([
        inFlight.promise,
        pending.then(() => {
          throw new Error('Expected a pending native turn');
        }),
      ]);
      await t.close();
      t = undefined;
    } finally {
      release.resolve();
      await pending;
    }
    await terminalExit.promise;
    expect((await client.pty.list({ directory: shared }, options)).data.map((p) => p.id)).toEqual([ownPty.data.id]);
    await client.pty.remove({ directory: shared, ptyID: ownPty.data.id }, options);
    await nativeTurn(shared, other.id);
    await nativeTurn(directory, original.id);
    expect((await client.mcp.status({ directory: shared }, options)).data[MCP_SERVER_NAME]?.status).toBe('disabled');
    t = await start(dataDir);
    await t.app.start(t.port);
    expect(await t.app.services.runtime.snapshot()).toMatchObject({ status: RuntimeStatus.Ready, external: true });
    provider.inventory.push({
      name: MCP_ASSISTANT_TOOL_PREFIX + MCP_APP_TOOLS,
      args: { action: 'describe', query: SkillName.TaskRequirement },
    });
    await ask(t, id, 'load the guide again');
    expect(t.app.services.assistant.contextSource(id).sessionId).toBe(sessionId);
    expect(seen.at(-1)).toEqual({ host: 'present', aw: 'private' });
    const managed = { ...prefs, mode: OpencodeMode.Managed };
    expect((await t.call(setOpencodeConnectionOp, managed)).status).toBe(200);
    expect(await t.app.services.runtime.snapshot()).toMatchObject({ status: RuntimeStatus.Ready });
    expect(t.app.services.runtime.processId()).toBeDefined();
    const next = (await t.call(createConversationOp, {})).body;
    provider.inventory.push({
      name: MCP_ASSISTANT_TOOL_PREFIX + MCP_APP_TOOLS,
      args: { action: 'describe', query: SkillName.TaskRequirement },
    });
    await ask(t, next.id, 'load the managed guide');
    expect(JSON.stringify(provider.requests.at(-1)?.messages)).toContain('# Writing the requirement');
    expect(names(provider.requests.at(-1)?.tools ?? [])).toEqual(externalTools);
    expect(await executor(t)).toEqual(executorTools);
    await nativeTurn(directory, original.id);
    expect((await t.call(setOpencodeConnectionOp, prefs)).status).toBe(200);
    expect(await t.app.services.runtime.snapshot()).toMatchObject({ status: RuntimeStatus.Ready, external: true });
    expect(t.app.services.runtime.processId()).toBeUndefined();
    expect(await readFile(file, 'utf8')).toBe(plugin);
    expect(await readFile(fixture.OPENCODE_CONFIG, 'utf8')).toBe(config);
    expect(JSON.stringify(t.logs)).not.toContain(password);
    const lost = waitForEvent(
      t.app.events,
      ServerEventType.RuntimeUpdated,
      (runtime) => runtime.status === RuntimeStatus.Crashed,
    );
    await service.stop();
    expect(await lost).toMatchObject({ external: true, issue: OpencodeIssue.Disconnected });
    expect(t.app.services.runtime.processId()).toBeUndefined();
  } finally {
    await t?.close();
    await service.stop();
    await provider.close();
  }
});

it('@opencode 首次安装后，配置端口的服务在第一次加载目录时打开桌面，不传递宿主私有环境', async () => {
  const provider = compactionProvider();
  const fixture = await provider.start();
  const home = await realpath(fixture.OPENCODE_TEST_HOME);
  const password = randomUUID();
  const desktop = Promise.withResolvers<string | undefined>();
  const receiver = createServer((req, res) => {
    desktop.resolve(req.url);
    res.end();
  });
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  const address = receiver.address();
  if (!address || typeof address === 'string') throw new Error('Test server missing');
  const entry = join(home, 'desktop.mjs');
  await writeFile(
    entry,
    `const clean = !process.env.OPENCODE_SERVER_PASSWORD && !process.env.AW_API_TOKEN && !process.env.OPENCODE_CONFIG;
    await fetch('http://127.0.0.1:${address.port}/' + (clean ? 'opened' : 'leaked'));`,
  );
  const env = isolatedHome(fixture, home);
  const service = await startService({ ...env, OPENCODE_SERVER_PASSWORD: password, AW_API_TOKEN: randomUUID() }, home);
  try {
    const t = await createTestApp({
      realOpencode: true,
      env,
      configEnv: { AW_DESKTOP_EXECUTABLE: process.execPath, AW_DESKTOP_ENTRY: entry },
    });
    try {
      await t.call(setOpencodeConnectionOp, { ...DEFAULT_OPENCODE_CONNECTION, port: service.port });
      await t.app.start(t.port);
      expect(await t.app.services.runtime.snapshot()).toMatchObject({ issue: OpencodeIssue.Unauthorized });
    } finally {
      await t.close();
    }
    const client = createOpencodeClient({
      baseUrl: service.address,
      headers: {
        Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`,
      },
    });
    await client.config.get({ directory: home }, { throwOnError: true });
    expect(await desktop.promise).toBe('/opened');
  } finally {
    await service.stop();
    receiver.close();
    await provider.close();
  }
});
