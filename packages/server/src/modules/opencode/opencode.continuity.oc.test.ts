import { readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AssistantPage,
  AssistantTurnStatus,
  changeWorkspaceMcpOp,
  createConversationOp,
  createManagedMcpServerOp,
  DEFAULT_OPENCODE_CONNECTION,
  ErrorCode,
  ExternalMcpTransport,
  forkAssistantMessageOp,
  getAssistantHistoryOp,
  MCP_TOOL_PREFIX,
  McpToolName,
  OpencodeIssue,
  OpencodeMode,
  openDevelopmentConversationOp,
  RuntimeStatus,
  replanOp,
  ServerEventType,
  sendAssistantMessageOp,
  setOpencodeConnectionOp,
  updateSettingsOp,
  workspaceToolsOp,
} from '@aw/shared';
import { createOpencodeClient } from '@opencode-ai/sdk/v2';
import { expect, it, type TestContext } from 'vitest';
import { z } from 'zod';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { testCipher } from '../../../test/helpers/cipher.ts';
import { compactionProvider } from '../../../test/helpers/compaction-provider.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { startProbe } from '../../../test/helpers/external-mcp.ts';
import { isolatedHome, startService } from '../../../test/helpers/local-opencode.ts';
import { addProject, createTask, finalVerify, planArgs, taskReaches } from '../../../test/helpers/tasks.ts';

async function setup(
  ctx: TestContext,
  {
    atlas,
    shared = false,
    offline = false,
    hostDeny = false,
    stdio = false,
  }: {
    offline?: boolean;
    atlas?: Awaited<ReturnType<typeof startProbe>>;
    shared?: boolean;
    hostDeny?: boolean;
    stdio?: boolean;
  } = {},
) {
  const provider = compactionProvider();
  const fixture = await provider.start();
  ctx.onTestFinished(() => provider.close());
  const home = await realpath(fixture.OPENCODE_TEST_HOME);
  if (hostDeny) {
    const path = fixture.OPENCODE_CONFIG;
    const config = JSON.parse(await readFile(path, 'utf8'));
    await writeFile(path, JSON.stringify({ ...config, permission: { websearch: 'deny' } }));
  }
  // 脚本模型只记录工具定义、回答文本或提交本地任务计划。
  const env = { ...isolatedHome(fixture, home), OPENCODE_ENABLE_EXA: '1' };
  const service = await startService(env, home);
  ctx.onTestFinished(() => service.stop());
  const client = createOpencodeClient({ baseUrl: service.address, throwOnError: true });
  // 只有同库对照组共用 fixture 的 OpenCode 数据库，其余路径继续分开。
  const t = await createTestApp({
    realOpencode: true,
    cipher: testCipher,
    env: {
      ...env,
      ...(shared ? {} : { OPENCODE_DB: join(home, 'managed.db') }),
      XDG_DATA_HOME: join(home, 'managed-data'),
    },
    configEnv: { AW_DESKTOP_EXECUTABLE: process.execPath },
  });
  ctx.onTestFinished(() => t.close());
  const pref = { ...DEFAULT_OPENCODE_CONNECTION, port: service.port, autoLaunch: false };
  expect((await t.call(setOpencodeConnectionOp, pref)).status).toBe(200);
  if (stdio) {
    const config = await t.call(createManagedMcpServerOp, {
      name: 'ledger',
      transport: ExternalMcpTransport.Local,
      command: [
        process.execPath,
        fileURLToPath(new URL('../../../test/fixtures/design-accounting-mcp.mjs', import.meta.url)),
      ],
    });
    expect(config.body.enabled).toBe(true);
  }
  if (atlas)
    expect(
      (
        await t.call(createManagedMcpServerOp, {
          name: 'atlas',
          transport: ExternalMcpTransport.Remote,
          url: atlas.url,
          headers: atlas.headers,
        })
      ).body.enabled,
    ).toBe(true);
  expect(
    (await t.call(updateSettingsOp, { 'ai.defaultModel': 'fixture/inventory', 'network.offline': offline })).status,
  ).toBe(200);
  await t.app.start(t.port);
  const { runtime, assistant, opencode } = t.app.services;
  expect(await runtime.snapshot()).toMatchObject({ status: RuntimeStatus.Ready, external: true, offline });
  const create = async () => (await t.call(createConversationOp, {})).body.id;
  return { t, provider, pref, client, runtime, assistant, opencode, create };
}

function send(t: TestApp, id: string, text: string) {
  return t.call(sendAssistantMessageOp, { id, context: { page: AssistantPage.Home, params: {} }, text });
}
async function ask(t: TestApp, id: string, text: string) {
  const done = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy, 30000);
  expect((await send(t, id, text)).status).toBe(200);
  expect((await done).usage.latest?.status).toBe(AssistantTurnStatus.Completed);
}

function toolNames(provider: ReturnType<typeof compactionProvider>, start: number) {
  const turn = provider.requests.slice(start).findLast((r) => r.tools.length > 0);
  return z
    .array(z.object({ function: z.object({ name: z.string() }) }))
    .parse(turn?.tools)
    .map((tool) => tool.function.name);
}

it('复用服务中已有任务的重新规划也遵循离线开关，不重复写权限', async (ctx) => {
  const { t, provider, runtime, opencode } = await setup(ctx);
  const { project } = await addProject(t, { checkCommand: null });
  const submit = () => {
    provider.inventory.push({
      name: MCP_TOOL_PREFIX + McpToolName.SubmitPlan,
      args: planArgs([{ key: 'impl' }, finalVerify(['impl'])]),
    });
    return taskReaches(t, 'plan_review', 30000);
  };
  const ready = submit();
  const task = await createTask(t, { projectId: project.id, workflow: 'feature', checkpoints: { confirm_plan: true } });
  await ready;
  expect(toolNames(provider, 0)).toContain('websearch');
  const current = () => {
    const attempts = t.app.services.attempts;
    const last = attempts.latestPlanAttempt(task.id);
    if (!last) throw new Error('Plan attempt missing');
    return attempts.get(last.id);
  };
  const initial = current();
  const sessionId = initial.opencodeSessionId;
  if (!sessionId) throw new Error('Missing plan session');
  const search = [];
  const counts = [];
  for (const offline of [true, true, false]) {
    expect((await t.call(updateSettingsOp, { 'network.offline': offline })).status).toBe(200);
    expect(await runtime.restart()).toMatchObject({ status: RuntimeStatus.Ready, offline });
    const start = provider.requests.length;
    const next = submit();
    expect((await t.call(replanOp, { id: task.id, feedback: '再核对修改范围' })).body.status).toBe('planning');
    await next;
    expect(current().opencodeSessionId).toBe(sessionId);
    search.push(toolNames(provider, start).includes('websearch'));
    counts.push((await opencode.sessionRules({ sessionId, directory: initial.directory })).length);
  }
  expect(search).toEqual([false, false, true]);
  expect(counts[1]).toBe(counts[0]);
});

it.for([OpencodeMode.Managed, OpencodeMode.External])('%s 离线切换双向作用于同一批会话', async (mode, ctx) => {
  const { t, runtime, provider, create, pref } = await setup(ctx);
  const id = await create();
  if (mode === OpencodeMode.Managed)
    expect((await t.call(setOpencodeConnectionOp, { ...pref, mode })).status).toBe(200);
  const search = async (id: string, text: string) => {
    const start = provider.requests.length;
    await ask(t, id, text);
    return toolNames(provider, start).includes('websearch');
  };
  const change = async (offline: boolean) => {
    expect((await t.call(updateSettingsOp, { 'network.offline': offline })).status).toBe(200);
    expect(await runtime.restart()).toMatchObject({ status: RuntimeStatus.Ready, offline });
    expect(runtime.processId() !== undefined).toBe(mode === OpencodeMode.Managed);
  };
  const online = await search(id, 'online');
  await change(true);
  const continued = await search(id, 'offline old');
  const fresh = await create();
  const created = await search(fresh, 'offline new');
  await change(false);
  const backOnline = await search(fresh, 'back online');
  const restored = await search(id, 'back to original');
  expect({ online, continued, created, backOnline, restored }).toEqual({
    online: true,
    continued: false,
    created: false,
    backOnline: true,
    restored: true,
  });
});

it('恢复在线不覆盖宿主本来就有的搜索限制', async (ctx) => {
  const { t, create, runtime, provider } = await setup(ctx, { offline: true, hostDeny: true });
  const id = await create();
  await ask(t, id, 'offline');
  await t.call(updateSettingsOp, { 'network.offline': false });
  expect(await runtime.restart()).toMatchObject({ status: RuntimeStatus.Ready, external: true, offline: false });
  const start = provider.requests.length;
  await ask(t, id, 'online without search');
  expect(toolNames(provider, start)).not.toContain('websearch');
});

it('离线状态下反复发送消息不会重复追加相同权限', async (ctx) => {
  const { t, create, opencode, assistant } = await setup(ctx, { offline: true });
  const id = await create();
  const snapshots = [];
  for (const text of ['one', 'two', 'three', 'four']) {
    await ask(t, id, text);
    const { sessionId, directory } = assistant.contextSource(id);
    if (!sessionId) throw new Error('Session missing');
    snapshots.push(await opencode.sessionRules({ directory, sessionId }));
  }
  expect(snapshots[0]).toContainEqual({ permission: 'websearch', pattern: '*', action: 'deny' });
  expect(snapshots.map((r) => r.length)).toEqual(Array(4).fill(snapshots[0]?.length));
  for (const snapshot of snapshots) expect(snapshot).toEqual(snapshots[0]);
});

it.for(['restart', 'disconnect', 'reconnect', 'connect', 'stopped', 'continue', 'replace', 'released'] as const)(
  '同一目录中其他客户端替换了动态 MCP，%s 保留现有服务',
  async (action, ctx) => {
    const atlas = await startProbe();
    ctx.onTestFinished(() => atlas.close());
    const other = await startProbe();
    ctx.onTestFinished(() => other.close());
    const { t, client, runtime, opencode, provider } = await setup(ctx, { atlas });
    const { project, repo } = await addProject(t);
    const directory = repo.path;
    const { id } = (
      await t.call(openDevelopmentConversationOp, { projectId: project.id, kind: 'direct', agentId: 'build' })
    ).body;
    expect((await t.call(workspaceToolsOp, { id })).status).toBe(200);
    const ref = { directory, name: 'atlas' };
    const options = { throwOnError: true } as const;
    const status = async () => (await client.mcp.status({ directory }, options)).data.atlas?.status;
    expect(await status()).toBe('connected');
    if (action === 'released') await opencode.setMcpConnection(directory, 'atlas', false);
    else if (action !== 'replace') await client.mcp.disconnect(ref, options);
    await client.mcp.add(
      { ...ref, config: { type: 'remote', url: other.url, headers: other.headers, oauth: false } },
      options,
    );
    expect(await status()).toBe('connected');
    if (action === 'released') {
      const list = await t.call(workspaceToolsOp, { id });
      expect(list.body.servers.find((item) => item.name === 'atlas')).toMatchObject({ hostControlled: true });
    }
    if (action === 'stopped' || action === 'released') {
      await client.mcp.disconnect(ref, options);
      expect((await t.call(changeWorkspaceMcpOp, { id, name: 'atlas', action: 'connect' })).status).toBe(409);
      expect((await runtime.restart()).status).toBe(RuntimeStatus.Ready);
      await expect(opencode.mcpStatus(directory)).rejects.toMatchObject({ details: { issue: OpencodeIssue.Conflict } });
      expect(await status()).toBe('disabled');
      return;
    }
    if (action === 'continue') {
      const list = await t.call(workspaceToolsOp, { id });
      expect.soft(list.body.servers.find((item) => item.name === 'atlas')).toMatchObject({ hostControlled: true });
      const requests = provider.requests.length;
      const result = await send(t, id, 'do not use a replacement');
      expect(result.status).toBe(409);
      expect(result.raw.json().error.details.issue).toBe(OpencodeIssue.Conflict);
      expect(provider.requests.length).toBe(requests);
      expect(await status()).toBe('connected');
      return;
    }
    if (action === 'restart' || action === 'replace') {
      expect((await runtime.restart()).status).toBe(RuntimeStatus.Ready);
      expect(await status()).toBe('connected');
      await expect(opencode.mcpStatus(directory)).rejects.toMatchObject({ details: { issue: OpencodeIssue.Conflict } });
      expect(await status()).toBe('connected');
      return;
    }
    const response = await t.call(changeWorkspaceMcpOp, { id, name: 'atlas', action });
    expect(await status(), `工作区断开请求返回 HTTP ${response.status}`).toBe('connected');
    expect(response.status).toBe(409);
    expect(response.raw.json().error.details).toMatchObject({ issue: OpencodeIssue.Conflict, name: 'atlas' });
  },
);

it('本地 stdio 服务通过复用连接登记、停用、再连接与跨重启恢复', async (ctx) => {
  const { t, runtime, client, opencode, provider } = await setup(ctx, { stdio: true });
  const { repo, project } = await addProject(t);
  const directory = repo.path;
  const { id } = (
    await t.call(openDevelopmentConversationOp, { projectId: project.id, kind: 'direct', agentId: 'build' })
  ).body;
  const options = { throwOnError: true } as const;
  const state = async () => (await client.mcp.status({ directory }, options)).data.ledger?.status;
  expect((await opencode.mcpStatus(directory)).ledger?.status).toBe('connected');
  expect((await t.call(changeWorkspaceMcpOp, { id, name: 'ledger', action: 'enable' })).status).toBe(200);
  const tools = async () => {
    const start = provider.requests.length;
    await ask(t, id, 'check ledger');
    return toolNames(provider, start);
  };
  expect(await tools()).toContain('ledger_lookup');
  await opencode.setMcpConnection(directory, 'ledger', false);
  expect(await state()).toBe('disabled');
  await opencode.setMcpConnection(directory, 'ledger', true);
  expect(await tools()).toContain('ledger_lookup');
  expect((await runtime.restart()).status).toBe(RuntimeStatus.Ready);
  expect(await state()).toBe('disabled');
  expect((await opencode.mcpStatus(directory)).ledger?.status).toBe('connected');
  expect(await tools()).toContain('ledger_lookup');
});

it.for([true, false])('宿主另行追加的会话级搜索限制不能被 AW 当作离线规则解除，替换元数据=%s', async (replace, ctx) => {
  const { t, create, client, assistant, provider } = await setup(ctx);
  const id = await create();
  await ask(t, id, 'initial');
  const { directory, sessionId } = assistant.contextSource(id);
  if (!sessionId) throw new Error('Session missing');
  const ref = { directory, sessionID: sessionId };
  const options = { throwOnError: true } as const;
  await client.session.update(
    {
      ...ref,
      ...(replace && { metadata: { otherClient: 'keep' } }),
      permission: [{ permission: 'websearch', pattern: '*', action: 'deny' }],
    },
    options,
  );
  const start = provider.requests.length;
  await ask(t, id, 'unchanged manual deny');
  expect(toolNames(provider, start)).not.toContain('websearch');
  if (replace) expect((await client.session.get(ref, options)).data.metadata).toMatchObject({ otherClient: 'keep' });
});

it('切换到不同会话库后提示原会话缺失，可根据历史另开分支，切回时仍能续聊原会话', async (ctx) => {
  const { t, pref, assistant, runtime, create, provider } = await setup(ctx);
  const id = await create();
  await ask(t, id, 'original message');
  const initial = assistant.contextSource(id).sessionId;
  expect(initial).toBeTruthy();
  const before = assistant.history(id).entries;
  expect((await t.call(setOpencodeConnectionOp, { ...pref, mode: OpencodeMode.Managed })).status).toBe(200);
  expect((await runtime.snapshot()).status).toBe(RuntimeStatus.Ready);
  const old = await send(t, id, 'unsent draft');
  expect(old.status).toBe(409);
  expect(old.raw.json()).toMatchObject({ error: { code: ErrorCode.AssistantSessionMissing } });
  expect(assistant.history(id).entries).toEqual(before);
  expect(assistant.contextSource(id).sessionId).toBe(initial);
  await ask(t, await create(), 'fresh');
  const seq = old.raw.json().error.details.seq;
  expect(seq).toBe(before.at(-1)?.seq);
  const branch = await t.call(forkAssistantMessageOp, { id, seq, fromHistory: true });
  expect(branch.status).toBe(201);
  const child = branch.body.id;
  expect((await t.call(getAssistantHistoryOp, { id: child })).body.parent).toMatchObject({
    parentId: id,
    cutoffSeq: seq,
  });
  await ask(t, child, 'continue in a branch');
  const messages = JSON.stringify(provider.requests.at(-1)?.messages);
  expect(messages).toContain('original message');
  expect(messages).not.toContain('unsent draft');
  expect(assistant.contextSource(child).sessionId).not.toBe(initial);
  expect((await t.call(setOpencodeConnectionOp, pref)).status).toBe(200);
  await ask(t, id, 'back to original');
  expect(assistant.contextSource(id).sessionId).toBe(initial);
});
it('切换到同一会话库的托管实例应能原样续聊', async (ctx) => {
  const { t, create, pref, assistant, runtime } = await setup(ctx, { shared: true });
  const id = await create();
  await ask(t, id, 'first original');
  const initial = assistant.contextSource(id).sessionId;
  expect(initial).toBeTruthy();
  expect((await t.call(setOpencodeConnectionOp, { ...pref, mode: OpencodeMode.Managed })).status).toBe(200);
  expect(runtime.processId()).toBeDefined();
  await ask(t, id, 'continue on same database');
  expect(assistant.contextSource(id).sessionId).toBe(initial);
  expect((await t.call(setOpencodeConnectionOp, pref)).status).toBe(200);
  expect(await runtime.snapshot()).toMatchObject({ status: RuntimeStatus.Ready, external: true });
  await ask(t, id, 'back same database');
  expect(assistant.contextSource(id).sessionId).toBe(initial);
});
