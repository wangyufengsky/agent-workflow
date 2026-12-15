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
  DevelopmentRole,
  DevelopmentWorkspaceKind,
  delegateConversationOp,
  listConfirmationsOp,
  listDelegationsOp,
  MCP_ASSISTANT_TOOL_PREFIX,
  openDevelopmentConversationOp,
  PermissionDecision,
  replyAssistantPermissionOp,
  ServerEventType,
  sendAssistantMessageOp,
  updateSettingsOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { testCipher } from '../../../test/helpers/cipher.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

const tool = MCP_ASSISTANT_TOOL_PREFIX + AssistantToolName.DelegateWork;
const request = '请安排两位助手分别检查入口和测试并回报';
const goals = ['核对入口清单', '核对测试清单'];
const results = ['入口证据-A1', '测试证据-B2'];
type Request = {
  stream?: boolean;
  messages: { role: string; content: unknown }[];
  tools?: { function: { name: string } }[];
};

const writeRequest = '请委派助手修改说明并核对';
const filePath = 'change.txt';
const initial = 'BEFORE_DELEGATION';
const changed = 'AFTER_DELEGATION';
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
    if (body.tools?.length || (body.stream && JSON.stringify(body.messages.at(-1)).includes('Delegation result')))
      requests.push(body);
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
    const calls: { name: string; args: Record<string, string> }[] = [];
    if (last?.role === 'user' && text.includes(request) && names.includes(tool)) {
      for (const goal of goals) calls.push({ name: tool, args: { goal, expected: '列出核查证据' } });
    } else if (last?.role === 'user' && text.includes(writeRequest) && names.includes(tool)) {
      calls.push({
        name: tool,
        args: { goal: '改动核对标记', expected: '写入 change.txt', role: DevelopmentRole.Build },
      });
    } else if (
      last?.role === 'user' &&
      text.includes('改动核对标记') &&
      text.includes('预期输出：写入 change.txt') &&
      names.includes('edit')
    ) {
      calls.push({ name: 'read', args: { filePath } });
    } else if (last?.role === 'tool' && text.includes(initial) && names.includes('edit')) {
      calls.push({ name: 'edit', args: { filePath, oldString: initial, newString: changed } });
    }
    const dispatch = calls.length > 0;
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
      : { role: 'assistant', content: results[goals.findIndex((goal) => text.includes(goal))] ?? 'done' };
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
          models: { scripted: { name: 'Scripted', tool_call: true, limit: { context: 131072, output: 8192 } } },
        },
      },
    }),
  );
  t = await createTestApp({
    realOpencode: true,
    cipher: testCipher,
    env: { ...process.env, OPENCODE_CONFIG: config },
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
it('真实 OpenCode 将自然语言请求转成两次独立委派，单槽排队、回送有来源且不重发', async () => {
  await ask(request);
  expect(requests[0]?.tools?.map((t) => t.function.name)).toContain(tool);
  const jobs = await list();
  const outputs = requests.flatMap((b) => b.messages.filter((m) => m.role === 'tool').map((m) => m.content));
  expect(jobs, JSON.stringify(outputs)).toHaveLength(2);
  for (const job of jobs) {
    expect(JSON.stringify(outputs)).toContain(job.id);
    expect(job.role).toBe(DevelopmentRole.Readonly);
    await wait(job.childId);
  }
  expect(outputs.map((o) => (typeof o === 'string' ? JSON.parse(o).queuePosition : null)).sort()).toEqual([1, 2]);
  const childRequests = requests.filter(
    (r) =>
      !JSON.stringify(r.messages.at(-1)).includes('Delegation result') &&
      goals.some((goal) => JSON.stringify(r.messages.at(-1)?.content).includes(goal)) &&
      r.messages.at(-1)?.role === 'user',
  );
  expect(childRequests).toHaveLength(2);
  for (const child of childRequests) expect(child.tools?.map((t) => t.function.name)).not.toContain('edit');
  const completed = await list();
  for (const job of completed)
    expect(job).toMatchObject({ outcome: AssistantTurnStatus.Completed, result: results[goals.indexOf(job.goal)] });
  await wait(id);
  expect(requests.at(-1)?.tools ?? []).toEqual([]);
  const summary = JSON.stringify(requests.at(-1)?.messages.at(-1));
  for (const job of completed) {
    expect(summary).toContain(job.id);
    if (!job.result) throw new Error('Missing child result');
    expect(summary.split(job.result)).toHaveLength(2);
  }
  await ask('还有其他信息吗');
  expect(JSON.stringify(requests.at(-1)?.messages.at(-1))).not.toContain('Delegation result');
  expect(await list()).toHaveLength(2);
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
