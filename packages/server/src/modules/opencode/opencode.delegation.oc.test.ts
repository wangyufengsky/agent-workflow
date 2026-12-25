import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AssistantConfirmationStatus,
  AssistantPage,
  AssistantToolName,
  AssistantTurnStatus,
  cancelAssistantCallOp,
  confirmAssistantCallOp,
  createConversationOp,
  DevelopmentRole,
  DevelopmentWorkspaceKind,
  delegateConversationOp,
  listCollaborationsOp,
  listConfirmationsOp,
  listDelegationsOp,
  MCP_ASSISTANT_TOOL_PREFIX,
  openDevelopmentConversationOp,
  PermissionDecision,
  PermissionMode,
  replyAssistantPermissionOp,
  ServerEventType,
  sendAssistantMessageOp,
  setConversationPermissionModeOp,
  updateConversationOp,
  updateSettingsOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { testCipher } from '../../../test/helpers/cipher.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';
import { ToolCallStatus } from './opencode.events.ts';

const tool = MCP_ASSISTANT_TOOL_PREFIX + AssistantToolName.SessionSpawn;
const sendTool = MCP_ASSISTANT_TOOL_PREFIX + AssistantToolName.SessionSend;
const request = '请安排两位助手分别检查入口和测试并回报';
const goals = ['核对入口清单', '核对测试清单'];
const results = ['入口证据-A1', '测试证据-B2'];
type Request = {
  stream?: boolean;
  messages: { role: string; content: unknown }[];
  tools?: { function: { name: string } }[];
};

const writeRequest = '请委派助手修改说明并核对';
const readRequest = '请只读助手核实变更标记';
const readGoal = '只读核验变更文件';
const readProbe = '预期输出：读取原始标记';
const filePath = 'change.txt';
const initial = 'BEFORE_DELEGATION';
const changed = 'AFTER_DELEGATION';
const writeCalls = () => [
  { name: 'write', args: { filePath: join(repo.path, 'written.txt'), content: changed } },
  { name: 'edit', args: { filePath: join(repo.path, filePath), oldString: initial, newString: changed } },
  { name: 'bash', args: { command: 'echo changed > shell.txt', description: 'Write shell marker' } },
];
let t: TestApp;
let id: string;
let repo: Awaited<ReturnType<typeof addProject>>['repo'];
let model: ReturnType<typeof createServer>;
let dir: string;
const requests: Request[] = [];
beforeEach(async () => {
  requests.length = 0;
  model = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body: Request = JSON.parse(Buffer.concat(chunks).toString());
    if (body.tools?.length) requests.push(body);
    const base = { id: 'chatcmpl-scripted', created: 0, model: 'scripted' };
    const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
    if (!body.stream) {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          ...base,
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
          usage,
        }),
      );
      return;
    }
    const last = body.messages.at(-1);
    const text = JSON.stringify(last?.content ?? '');
    const names = body.tools?.map((t) => t.function.name) ?? [];
    const calls: { name: string; args: Record<string, unknown> }[] = [];
    // 父标题会复用第一条用户消息。会话来信中的标题只作来源，不能重新触发分工。
    const direct = last?.role === 'user' && !text.includes('[Message from session ');
    const recipient = text.match(/给会话 ([\w-]+) 发送进度/)?.[1];
    if (direct && recipient && names.includes(sendTool)) {
      calls.push({ name: sendTool, args: { targetSessionId: recipient, message: '核对完成' } });
    } else if (direct && text.includes(request) && names.includes(tool)) {
      for (const goal of goals) calls.push({ name: tool, args: { goal, expectedOutput: '列出核查证据' } });
    } else if (last?.role === 'user' && text.includes(readProbe)) {
      calls.push({ name: 'read', args: { filePath } });
    } else if (direct && text.includes(readRequest)) {
      calls.push({
        name: tool,
        args: { goal: readGoal, role: DevelopmentRole.Readonly, expectedOutput: '读取原始标记' },
      });
    } else if (direct && text.includes(writeRequest) && names.includes(tool)) {
      calls.push({
        name: tool,
        args: {
          goal: '改动核对标记',
          expectedOutput: '写入 change.txt',
          role: DevelopmentRole.Build,
          ...(text.includes('需要独立目录') ? { isolated: true } : {}),
        },
      });
    } else if (
      last?.role === 'user' &&
      text.includes('改动核对标记') &&
      text.includes('预期输出：写入 change.txt') &&
      names.includes('edit')
    ) {
      calls.push({ name: 'read', args: { filePath } });
    } else if (
      last?.role === 'tool' &&
      text.includes(initial) &&
      body.messages.some((m) => m.role === 'user' && JSON.stringify(m.content).includes(readGoal))
    ) {
      // 已读到真实文件。提供方仍按已知参数发起三种操作，观察原生回执及最终文件。
      calls.push(...writeCalls());
    } else if (last?.role === 'tool' && text.includes(initial) && names.includes('edit')) {
      calls.push({ name: 'edit', args: { filePath, oldString: initial, newString: changed } });
    }
    const dispatch = calls.length > 0;
    const child = last?.role === 'user' && text.includes('预期输出：列出核查证据');
    const delta = dispatch
      ? {
          role: 'assistant',
          tool_calls: calls.map(({ name, args }, index) => ({
            index,
            id: `call_delegate_${requests.length}_${index}`,
            type: 'function',
            function: { name, arguments: JSON.stringify(args) },
          })),
        }
      : { role: 'assistant', content: child ? results[goals.findIndex((goal) => text.includes(goal))] : 'done' };
    res.setHeader('content-type', 'text/event-stream');
    const send = (data: unknown) => res.write('data: ' + JSON.stringify(data) + '\n\n');
    const message = { ...base, object: 'chat.completion.chunk' };
    send({ ...message, choices: [{ index: 0, delta, finish_reason: null }] });
    send({ ...message, choices: [{ index: 0, delta: {}, finish_reason: dispatch ? 'tool_calls' : 'stop' }], usage });
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve));
  dir = await mkdtemp(join(tmpdir(), 'aw-oc-delegation-'));
  const config = join(dir, 'opencode.json');
  await writeFile(
    config,
    JSON.stringify({
      provider: {
        'aw-scripted': {
          npm: '@ai-sdk/openai-compatible',
          name: 'Scripted',
          options: { baseURL: 'http://127.0.0.1:' + (model.address() as AddressInfo).port + '/v1', apiKey: 'unused' },
          models: { scripted: { name: 'Scripted', tool_call: true } },
        },
      },
    }),
  );
  t = await createTestApp({
    realOpencode: true,
    cipher: testCipher,
    env: {
      ...process.env,
      OPENCODE_CONFIG: config,
      OPENCODE_TEST_HOME: dir,
      OPENCODE_DB: join(dir, 'opencode.db'),
      OPENCODE_DISABLE_MODELS_FETCH: '1',
      ...Object.fromEntries(['DATA', 'CONFIG', 'STATE', 'CACHE'].map((key) => [`XDG_${key}_HOME`, join(dir, key)])),
    },
  });
  await t.app.start(t.port);
  const added = await addProject(t, { files: { [filePath]: initial + '\n' } });
  const { project } = added;
  repo = added.repo;
  await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1, 'ai.defaultModel': 'aw-scripted/scripted' });
  id = (
    await t.call(openDevelopmentConversationOp, {
      projectId: project.id,
      kind: DevelopmentWorkspaceKind.Direct,
      agentId: DevelopmentRole.Build,
    })
  ).body.id;
});
afterEach(async () => {
  await t.close();
  await new Promise((resolve) => model.close(resolve));
  await rm(dir, { recursive: true, force: true });
});
const wait = async (chat: string) => {
  if (t.app.services.assistant.get(chat).busy)
    await waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === chat && !c.busy, 60000);
};
const ask = async (text: string) => {
  expect(
    (await t.call(sendAssistantMessageOp, { id, text, context: { page: AssistantPage.Home, params: {} } })).status,
  ).toBe(200);
  await wait(id);
};
const list = async () => (await t.call(listDelegationsOp, { id })).body.items;
it('真实 OpenCode 经本地脚本提供方调用两次 session_spawn，单槽排队、回送有来源且不重发', async () => {
  // session_spawn 回执提供子会话与委派 ID，队列位置来自实际调度事件。
  const positions = new Map<string, number>();
  const unsubscribe = t.app.events.subscribe((event) => {
    if (event.type !== ServerEventType.AssistantUpdated) return;
    const c = event.data;
    if (c.delegationParentId === id && c.queuePosition !== null && !positions.has(c.id))
      positions.set(c.id, c.queuePosition);
  });
  try {
    await ask(request);
  } finally {
    unsubscribe();
  }
  const names = requests[0]?.tools?.map((t) => t.function.name);
  expect(names).toContain(tool);
  expect(names).not.toContain(MCP_ASSISTANT_TOOL_PREFIX + AssistantToolName.DelegateWork);
  const jobs = await list();
  const outputs = requests.flatMap((b) => b.messages.filter((m) => m.role === 'tool').map((m) => m.content));
  expect(jobs, JSON.stringify(outputs)).toHaveLength(2);
  for (const job of jobs) {
    expect(JSON.stringify(outputs)).toContain(job.id);
    expect(JSON.stringify(outputs)).toContain(job.childId);
    expect(job.role).toBe(DevelopmentRole.Readonly);
    await wait(job.childId);
  }
  expect(jobs.map((job) => positions.get(job.childId)).sort()).toEqual([1, 2]);
  const childRequests = requests.filter(
    (r) =>
      JSON.stringify(r.messages.at(-1)?.content).includes('预期输出：列出核查证据') &&
      r.messages.at(-1)?.role === 'user',
  );
  expect(childRequests).toHaveLength(2);
  for (const child of childRequests) expect(child.tools?.map((t) => t.function.name)).not.toContain('edit');
  const completed = await list();
  for (const job of completed)
    expect(job).toMatchObject({ outcome: AssistantTurnStatus.Completed, result: results[goals.indexOf(job.goal)] });
  for (const job of completed)
    expect((await t.call(listDelegationsOp, { id: job.childId })).body.items).toHaveLength(0);
  await wait(id);
  const summary = JSON.stringify(requests.at(-1)?.messages.at(-1));
  for (const job of completed) {
    expect(summary).toContain(job.childId);
    if (!job.result) throw new Error('Missing child result');
    expect(summary.split(job.result)).toHaveLength(2);
  }
  expect(t.app.services.assistant.get(id).usage.turns).toBe(2);
  await ask('还有其他信息吗');
  const continuation = JSON.stringify(requests.at(-1)?.messages.at(-1));
  for (const result of results) expect(continuation).not.toContain(result);
  expect(continuation).not.toContain('Delegation result');
  expect(await list()).toHaveLength(2);
});

// 同一组合法请求由脚本提供方发出。既检查实际收到的工具清单，也检查原生回执和最终文件。
async function checkNativeWrites(conversationId: string, role: DevelopmentRole) {
  const writable = role === DevelopmentRole.Build;
  expect(t.app.services.assistant.get(conversationId)).toMatchObject({
    agent: { role },
    permissionMode: PermissionMode.Full,
    pendingPermissions: [],
    workspace: { directory: repo.path },
    usage: { latest: { status: AssistantTurnStatus.Completed } },
  });
  const request = requests.find((r) => JSON.stringify(r.messages.at(-1)?.content).includes(readProbe));
  const names = request?.tools?.map((item) => item.function.name);
  expect(names).toContain('read');
  for (const { name } of writeCalls()) expect(names?.includes(name), name).toBe(writable);
  const { sessionId, directory } = t.app.services.assistant.contextSource(conversationId);
  if (!sessionId) throw new Error('Missing native session');
  const history = await t.app.services.opencode.sessionMessages({ sessionId, directory });
  const tools = history.flatMap((m) => m.parts.filter((part) => part.type === 'tool'));
  const status = writable ? ToolCallStatus.Completed : ToolCallStatus.Error;
  expect(tools).toMatchObject([
    { tool: 'read', state: { status: ToolCallStatus.Completed, output: expect.stringContaining(initial) } },
    ...writeCalls().map(({ name, args }) => ({ tool: name, state: { status, input: args } })),
  ]);
  expect(await readFile(join(repo.path, filePath), 'utf8')).toBe(`${writable ? changed : initial}\n`);
  if (writable) {
    expect((await readFile(join(repo.path, 'written.txt'), 'utf8')).trim()).toBe(changed);
    expect((await readFile(join(repo.path, 'shell.txt'), 'utf8')).trim()).toBe('changed');
  } else expect(await repo.git('status', '--porcelain')).toBe('');
}

it.each([DevelopmentRole.Plan, DevelopmentRole.Readonly, DevelopmentRole.Build])(
  '真实 OpenCode 的 %s 主会话切到完全访问，原生写入、编辑和 Shell 仍按角色执行',
  async (agentId) => {
    expect((await t.call(updateConversationOp, { id, agentId })).status).toBe(200);
    expect((await t.call(setConversationPermissionModeOp, { id, permissionMode: PermissionMode.Full })).status).toBe(
      200,
    );
    await ask(`${readGoal}。${readProbe}`);
    await checkNativeWrites(id, agentId);
    expect(await list()).toEqual([]);
  },
);

it('真实 OpenCode 的只读下级继承完全访问时能读取原文，仍不能写入、编辑或执行 Shell', async () => {
  expect((await t.call(setConversationPermissionModeOp, { id, permissionMode: PermissionMode.Full })).status).toBe(200);
  await ask(readRequest);
  const [job] = await list();
  if (!job) throw new Error('Missing readonly child');
  await wait(job.childId);
  await wait(id);
  expect(await list()).toMatchObject([{ role: DevelopmentRole.Readonly, outcome: AssistantTurnStatus.Completed }]);
  await checkNativeWrites(job.childId, DevelopmentRole.Readonly);
});

it('真实 OpenCode 经插件给 session_send 注入原生调用标识，收发双方引用同一条消息', async () => {
  const peer = (await t.call(createConversationOp, { title: '进度收件人' })).body.id;
  await ask(`给会话 ${peer} 发送进度`);
  await wait(peer);
  const outbox = (await t.call(listCollaborationsOp, { id })).body.messages;
  const inbox = (await t.call(listCollaborationsOp, { id: peer })).body.messages;
  expect(outbox).toMatchObject([
    { id: expect.stringMatching(/^peer-[a-f0-9]{64}$/), peerId: peer, outgoing: true, content: '核对完成' },
  ]);
  expect(inbox).toMatchObject([{ id: outbox?.[0]?.id, peerId: id, outgoing: false, content: '核对完成' }]);
  expect(t.app.services.assistant.get(peer).usage.turns).toBe(1);
  expect(await list()).toHaveLength(0);
});

it('真实 OpenCode 未授权不派写，批准一次仅在委派的隔离目录修改文件', async () => {
  const pending = async () => {
    const approvals = (await t.call(listConfirmationsOp, { id })).body.items.filter(
      (c) => c.status === AssistantConfirmationStatus.Pending,
    );
    expect(approvals).toHaveLength(1);
    const [approval] = approvals;
    if (!approval) throw new Error('No pending confirmation');
    expect(approval.operationId).toBe(delegateConversationOp.id);
    return approval.id;
  };
  const status = (directory: string) => readFile(join(directory, filePath), 'utf8');
  await ask(writeRequest);
  const first = await pending();
  expect(await list()).toHaveLength(0);
  expect((await t.call(cancelAssistantCallOp, { id: first })).status).toBe(200);
  await wait(id);
  expect(await list()).toHaveLength(0);
  expect(await status(repo.path)).toBe(initial + '\n');
  await ask(writeRequest + '，需要独立目录');
  expect((await t.call(confirmAssistantCallOp, { id: await pending() })).status).toBe(200);
  const [job] = await list();
  if (!job) throw new Error('Missing approved delegation');
  expect(job.role).toBe(DevelopmentRole.Build);
  expect(job.directory).not.toBe(repo.path);
  const child = t.app.services.assistant.get(job.childId);
  const askPermission = child.pendingPermissions.length
    ? child
    : await waitForEvent(
        t.app.events,
        ServerEventType.AssistantUpdated,
        (c) => c.id === job.childId && c.pendingPermissions.length > 0,
      );
  const [permission] = askPermission.pendingPermissions;
  if (!permission) throw new Error('No edit permission requested');
  expect(permission.permission).toBe('edit');
  expect(permission.patterns.join(' ')).toContain(filePath);
  expect(await status(job.directory)).toBe(initial + '\n');
  expect(
    (
      await t.call(replyAssistantPermissionOp, {
        id: job.childId,
        permissionId: permission.permissionId,
        reply: PermissionDecision.Once,
      })
    ).status,
  ).toBe(200);
  await wait(job.childId);
  await wait(id);
  expect(await list()).toMatchObject([{ id: job.id, outcome: AssistantTurnStatus.Completed }]);
  expect(await status(job.directory)).toBe(changed + '\n');
  expect(await status(repo.path)).toBe(initial + '\n');
  expect((await repo.git('status', '--porcelain')).trim()).toBe('');
});
