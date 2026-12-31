import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AssistantTurnStatus,
  CacheMissReason,
  CONTEXT_MANAGER_ROLE_KEY,
  changeWorkspaceMcpOp,
  compactAssistantOp,
  createAssistantMemoryOp,
  createConversationOp,
  DevelopmentRole,
  getAssistantContextOp,
  insightsSummaryOp,
  listCompactionsOp,
  MCP_ASSISTANT_TOOL_PREFIX,
  openDevelopmentConversationOp,
  ServerEventType,
  sendAssistantMessageOp,
  trustDevelopmentProjectOp,
  updateConversationOp,
  updateRoleOp,
  updateSettingsOp,
} from '@aw/shared';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { z } from 'zod';
import type { TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { createScriptedApp } from '../../../test/helpers/local-opencode.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

const wire = z.object({
  model: z.string(),
  messages: z.array(z.object({ role: z.string(), content: z.unknown() })),
  tools: z.array(z.unknown()).default([]),
});
type Request = z.infer<typeof wire>;
const requests: Request[] = [];
const constraint = '不得推送，保留提交 c0ffee7';
const archive = '归档证据'.repeat(2250);
const recent = '最近核对 src/tasks.ts 的 TASK-719';
const summary =
  '## Goal\n核对任务\n## Constraints & Rules\n' +
  constraint +
  '\n## Completed & Decisions\n已核对历史证据\n## Current State & Next Steps\n继续核对';
const turns = [
  `${constraint}\n${archive}`,
  `${recent}\n${'detail '.repeat(920)}`,
  '继续 3',
  '继续 4',
  '继续 5',
  '继续 6',
];

async function scripted(req: IncomingMessage, res: ServerResponse) {
  const body: Buffer[] = [];
  for await (const part of req) body.push(Buffer.from(part));
  const request = wire.parse(JSON.parse(Buffer.concat(body).toString('utf8')));
  requests.push(request);
  const { model, messages } = request;
  const history = JSON.stringify(messages.at(-1));
  if (model === 'overflow' && history.includes(archive)) {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        error: {
          message: "This model's maximum context length is 32000 tokens. Please reduce your input.",
          code: 'context_length_exceeded',
          type: 'invalid_request_error',
        },
      }),
    );
    return;
  }
  const prior = history.includes(archive) || history.includes('<previous_summary>');
  const content = model === 'manager' && history.includes(constraint) && prior ? summary : '已核对';
  const base = { id: 'chatcmpl-context', created: 0, model, object: 'chat.completion.chunk' };
  const tool = model === 'rolling' && messages.at(-1)?.role === 'user' && history.includes('CHECK_TIME');
  // 小窗口交接后账单随原文移除而下降。rolling 在保留轮和后续工具步骤分别报告 91%。
  let tokens = 9000;
  if (model === 'tight' && !JSON.stringify(messages).includes(archive)) tokens = 4000;
  if (model === 'metered') tokens = 28000;
  if (model === 'rolling' && (tool || history.includes(recent))) tokens = 28200;
  const delta = tool
    ? {
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: 'call_time',
            type: 'function',
            function: {
              name: 'agent-workflow-app_app_call',
              arguments: JSON.stringify({ name: 'get_current_time', args: {} }),
            },
          },
        ],
      }
    : { role: 'assistant', content };
  const usage = {
    prompt_tokens: tokens,
    completion_tokens: 4,
    total_tokens: tokens + 4,
    ...(history.includes('savedindigoexample') && { prompt_tokens_details: { cached_tokens: 6000 } }),
  };
  res.setHeader('content-type', 'text/event-stream');
  res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
  res.write(
    `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }], usage })}\n\n`,
  );
  res.end('data: [DONE]\n\n');
}

const server = createServer((req, res) => void scripted(req, res));
let t: TestApp;
let home: string;
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected scripted provider address');
  home = await mkdtemp(join(tmpdir(), 'aw-compaction-oc-'));
  const config = join(home, 'opencode.json');
  const spec = (context: number) => ({ name: 'Scripted', tool_call: true, limit: { context, output: 1024 } });
  await writeFile(
    config,
    JSON.stringify({
      enabled_providers: ['fixture'],
      provider: {
        fixture: {
          npm: '@ai-sdk/openai-compatible',
          options: { baseURL: `http://127.0.0.1:${address.port}/v1`, apiKey: 'unused' },
          models: {
            wide: spec(128000),
            tight: spec(11000),
            budget: spec(14000),
            metered: spec(32000),
            rolling: { ...spec(128000), limit: { context: 128000, input: 30976, output: 1024 } },
            overflow: spec(32000),
            manager: spec(64000),
          },
        },
      },
    }),
  );
  t = await createScriptedApp(config);
  await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1, 'ai.defaultModel': 'fixture/wide' });
  const role = t.app.services.roles.getByKey(CONTEXT_MANAGER_ROLE_KEY);
  expect((await t.call(updateRoleOp, { id: role.id, model: 'fixture/manager' })).status).toBe(200);
});
afterAll(async () => {
  await t.close();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(home, { recursive: true, force: true });
});

async function send(id: string, text: string) {
  const previous = t.app.services.assistant.get(id).usage.latest?.id;
  const idle = waitForEvent(
    t.app.events,
    ServerEventType.AssistantUpdated,
    (c) => c.id === id && !c.busy && c.usage.latest !== null && c.usage.latest.id !== previous,
    30000,
  );
  const response = await t.call(sendAssistantMessageOp, { id, text, context: { page: 'home', params: {} } });
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  const result = (await idle).usage.latest;
  expect(result?.status, JSON.stringify(result)).toBe(AssistantTurnStatus.Completed);
  return result;
}

async function run(model: string, inputs = turns) {
  const start = requests.length;
  const {
    body: { id },
  } = await t.call(createConversationOp, { modelPreference: { model: `fixture/${model}`, variant: null } });
  for (const text of inputs) await send(id, text);
  const all = requests.slice(start);
  const main = all.filter((r) => r.model === model);
  expect(main).toHaveLength(inputs.length);
  return {
    id,
    all,
    last: JSON.stringify(main.at(-1)?.messages),
    total: all.reduce((sum, r) => sum + Buffer.byteLength(JSON.stringify(r)), 0),
  };
}

it('@opencode T16 同一会话的真实输入账单只增减本轮变化的工具定义，越过可用窗口才自动交接', async () => {
  // 14,000 窗口预留 1,024 输出和 15% 交接空间。首轮的 9,000 输入已包含这份工具。
  const usable = 14000 - 1024 - 2100;
  const padding = 'x'.repeat(12000);
  const service = `
    import { McpServer } from '${import.meta.resolve('@modelcontextprotocol/sdk/server/mcp.js')}';
    import { StdioServerTransport } from '${import.meta.resolve('@modelcontextprotocol/sdk/server/stdio.js')}';
    const server = new McpServer({ name: 'ledger', version: '1' });
    server.registerTool('lookup', { description: 'x'.repeat(${padding.length}) }, async () => ({ content: [] }));
    await server.connect(new StdioServerTransport());
  `;
  const ledger = { type: 'local', command: [process.execPath, '--input-type=module', '-e', service] };
  const { project } = await addProject(t, { files: { 'opencode.json': JSON.stringify({ mcp: { ledger } }) } });
  expect((await t.call(trustDevelopmentProjectOp, { projectId: project.id, trusted: true })).status).toBe(204);
  const {
    body: { id },
  } = await t.call(openDevelopmentConversationOp, {
    projectId: project.id,
    kind: 'direct',
    agentId: DevelopmentRole.Build,
    modelPreference: { model: 'fixture/budget', variant: null },
  });
  const change = async (action: 'enable' | 'disable') => {
    const result = await t.call(changeWorkspaceMcpOp, { id, name: 'ledger', action });
    expect(result.status).toBe(200);
  };
  const tokens = (request: Request, rate: number) => Math.ceil(Buffer.byteLength(JSON.stringify(request.tools)) / rate);
  const step = async (text: string, compact = false) => {
    const start = requests.length;
    const turn = await send(id, text);
    expect(turn).toMatchObject({ tokensInput: 9000, tokensOutput: 4 });
    const sequence = requests.slice(start);
    expect(sequence.map((r) => r.model)).toEqual(compact ? ['manager', 'budget'] : ['budget']);
    const main = sequence.at(-1);
    const { body } = await t.call(getAssistantContextOp, { id });
    const { budget } = body;
    if (!main || !budget?.toolSizes) throw new Error('Missing provider request or budget');
    expect(body).toMatchObject({ measuredInput: 9000, reconstructed: false, compactions: compact ? 1 : 0 });
    const cost = tokens(main, budget.bytesPerToken);
    expect(budget.toolTokens + budget.externalTokens).toBe(cost);
    expect(body.historyParts.tools).toBe(cost);
    return { main, budget, body };
  };
  await change('enable');
  const initial = await step('对照原始账单');
  const { directory, sessionId } = t.app.services.assistant.contextSource(id);
  if (!sessionId) throw new Error('Missing native session');
  const history = await t.app.services.opencode.sessionMessages({ directory, sessionId });
  const receipt = history.at(-1)?.info;
  if (receipt?.role !== 'assistant') throw new Error('Missing native reply');
  expect(receipt.tokens).toMatchObject({ input: 9000, output: 4 });
  const input = receipt.tokens.input;
  expect(input).toBeLessThan(usable);
  const stable = await step('继续核对');
  expect(initial.budget.cacheMissReason).toBe(CacheMissReason.FirstTurn);
  expect(stable.budget.cacheMissReason).toBe(CacheMissReason.Stable);
  expect(stable.main.tools).toEqual(initial.main.tools);
  expect(stable.body.messages).toContainEqual(expect.objectContaining({ id: receipt.id, sent: true }));
  expect(stable.budget.calibrated).toBe(true);
  expect(input + stable.budget.externalTokens).toBeGreaterThanOrEqual(usable);

  // 撤销一项，用等量正文抵消释放的定义。忽略抵扣会提前交接，再授权时漏算则不会交接。
  await change('disable');
  const smaller = await step(padding);
  expect(smaller.budget.cacheMissReason).toBe(CacheMissReason.ToolsChanged);
  const tool = z.object({ function: z.object({ name: z.string() }) });
  const retained = initial.main.tools.filter((value) => tool.parse(value).function.name !== 'ledger_lookup');
  expect(retained).toHaveLength(initial.main.tools.length - 1);
  expect(smaller.main.tools).toEqual(retained);
  expect(JSON.stringify(smaller.main.messages)).toContain(padding);
  expect(smaller.budget.externalTokens).toBe(0);
  // 每轮都按该轮校准的字节比例比较两份提供方实收清单，不能直接相减不同轮次的估值。
  const rate = smaller.budget.bytesPerToken;
  const released = tokens(stable.main, rate) - tokens(smaller.main, rate);
  const withoutCredit = input + Math.ceil(padding.length / rate);
  expect(withoutCredit).toBeGreaterThanOrEqual(usable);
  expect(withoutCredit - released).toBeLessThan(usable);

  await change('enable');
  const larger = await step('复核新账单', true);
  expect(larger.budget.cacheMissReason).toBe(CacheMissReason.Compacted);
  expect(larger.main.tools).toEqual(initial.main.tools);
  const nextRate = larger.budget.bytesPerToken;
  const added = tokens(larger.main, nextRate) - tokens(smaller.main, nextRate);
  expect(larger.budget.externalTokens).toBe(added);
  expect(input + added).toBeGreaterThanOrEqual(usable);
  expect(JSON.stringify(larger.main.messages)).toContain('[AW prior work]');
  expect(JSON.stringify(larger.main.messages)).toContain('复核新账单');
  expect(t.app.services.assistant.contextSource(id).sessionId).toBe(sessionId);
});

it('@opencode 六轮实际请求在含交接开销时也收敛，原历史可查，约束和近期原文进入后续每轮', async () => {
  const control = await run('wide');
  const compacted = await run('tight');
  const managers = compacted.all.filter((r) => r.model === 'manager');
  expect(managers).toHaveLength(1);
  expect(managers[0]?.tools).toEqual([]);
  expect(JSON.stringify(managers[0]?.messages)).toContain('## Constraints & Rules');
  expect(JSON.stringify(managers[0]?.messages)).toContain('<history>');
  expect(control.last).toContain(archive);
  for (const request of compacted.all.filter((r) => r.model === 'tight').slice(1)) {
    const messages = JSON.stringify(request.messages);
    const roles = request.messages.filter((m) => m.role !== 'system').map((m) => m.role);
    expect(roles[0]).toBe('user');
    expect(roles.every((r, i) => r !== roles[i + 1])).toBe(true);
    expect(messages).not.toContain(archive);
    expect(messages).toContain(constraint);
    expect(messages).toContain(recent);
    expect(messages.match(/\[AW prior work\]/g)).toHaveLength(1);
  }
  const record = (await t.call(listCompactionsOp, { id: compacted.id })).body.items;
  expect(record).toMatchObject([{ trigger: 'auto', model: 'fixture/manager', summaryText: summary }]);
  const { directory, sessionId } = t.app.services.assistant.contextSource(compacted.id);
  if (!sessionId) throw new Error('Missing retained session');
  const history = await t.app.services.runtime
    .sdk()
    .session.messages({ sessionID: sessionId, directory }, { throwOnError: true });
  expect(JSON.stringify(history.data)).toContain(archive);
  expect(JSON.stringify(history.data)).not.toContain('[AW prior work]');
  console.info('scripted input bytes', {
    baseline: control.total,
    withManager: compacted.total,
    lastBaseline: Buffer.byteLength(control.last),
    lastCompacted: Buffer.byteLength(compacted.last),
  });
  expect(Buffer.byteLength(compacted.last)).toBeLessThan(Buffer.byteLength(control.last) * 0.6);
  expect(compacted.total).toBeLessThan(control.total);
}, 120000);

it('@opencode 首次按账单交接，之后新历史再次超窗才滚动合并上一摘要和增量', async () => {
  // 首轮与第二轮合计小于 26,176 tokens，后续相邻两批合计约 27,000 tokens。
  const batches = turns.map((text, i) => (i === 0 ? text : `批次${i}：${'证'.repeat(18000)}`));
  const { id, all } = await run('metered', batches);
  const managers = all.filter((r) => r.model === 'manager');
  expect(managers).toHaveLength(batches.length - 1);
  const rows = (await t.call(listCompactionsOp, { id })).body.items;
  expect(new Set(rows.map((r) => r.boundaryMessageId)).size).toBe(managers.length);
  for (const [i, request] of managers.entries()) {
    const history = JSON.stringify(request.messages.at(-1));
    expect(history).toContain(batches[i]?.slice(0, 4));
    if (i === 0) continue;
    expect(history).toContain('<previous_summary>');
    expect(history).toContain(constraint);
    expect(history).toContain('<new_history>');
    expect(history).not.toContain(archive);
  }
  for (const request of all.filter((r) => r.model === 'metered').slice(1)) {
    const sent = JSON.stringify(request.messages);
    expect(sent).toContain(constraint);
    expect(sent.match(/\[AW prior work\]/g)).toHaveLength(1);
  }
}, 120000);

it('@opencode 手动压缩后，保留轮的旧账单失效，工具步骤的新账单达到 91% 时先交接再续跑', async () => {
  const { id } = await run('rolling', turns.slice(0, 2));
  const context = async () => (await t.call(getAssistantContextOp, { id })).body;
  expect(await context()).toMatchObject({ measuredInput: 28200, limit: 30976 });
  expect((await t.call(compactAssistantOp, { id })).status).toBe(204);
  const after = await context();
  expect(after.historyEstimate).toBeLessThan(28200);
  expect(after.measuredInput).toBeNull();
  const start = requests.length;
  const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy, 30000);
  await t.call(sendAssistantMessageOp, { id, text: 'CHECK_TIME', context: { page: 'home', params: {} } });
  expect((await idle).usage.latest?.status).toBe(AssistantTurnStatus.Completed);
  const sequence = requests.slice(start);
  expect(sequence.map((r) => r.model)).toEqual(['rolling', 'manager', 'rolling']);
  expect(JSON.stringify(sequence[0]?.messages)).toContain(recent);
  expect(JSON.stringify(sequence[1]?.messages)).toContain('<previous_summary>');
  const sent = sequence[2]?.messages;
  expect(JSON.stringify(sent)).not.toContain(recent);
  expect(JSON.stringify(sent)).toContain('CHECK_TIME');
  expect(sent?.at(-1)?.role).toBe('tool');
  expect(await context()).toMatchObject({
    measuredInput: 9000,
    compactions: 2,
    budget: { cacheMissReason: CacheMissReason.Compacted },
  });
});

it.each(['助手', '共享项目'])(
  '@opencode 服务商实际拒绝输入后在原会话交接一次，重发不再带超长请求（%s）',
  async (scope) => {
    const start = requests.length;
    const modelPreference = { model: 'fixture/overflow', variant: null };
    const {
      body: { id },
    } =
      scope === '助手'
        ? await t.call(createConversationOp, { modelPreference })
        : await t.call(openDevelopmentConversationOp, {
            projectId: (await addProject(t)).project.id,
            kind: 'direct',
            agentId: DevelopmentRole.Build,
            modelPreference,
          });
    const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy, 30000);
    await t.call(sendAssistantMessageOp, {
      id,
      text: `${constraint}\n${archive}`,
      context: { page: 'home', params: {} },
    });
    const result = (await idle).usage.latest;
    const sequence = requests.slice(start);
    expect(sequence.map((r) => r.model)).toEqual(['overflow', 'manager', 'overflow']);
    expect(result?.status, JSON.stringify(result)).toBe(AssistantTurnStatus.Completed);
    const sent = JSON.stringify(sequence.at(-1)?.messages);
    expect(sent).toContain(constraint);
    expect(sent).not.toContain(archive);
    expect((await t.call(listCompactionsOp, { id })).body.items).toHaveLength(1);
  },
  60000,
);

it('@opencode 两轮 FTS5 召回仅变动消息尾部，真实请求的前缀、账单和切换归因保持对应', async () => {
  const { project } = await addProject(t);
  for (const prefix of ['amber', 'indigo'])
    for (let i = 0; i < 4; i++)
      await t.call(createAssistantMemoryOp, { content: `saved${prefix}example${i}`, projectId: project.id });
  const {
    body: { id },
  } = await t.call(openDevelopmentConversationOp, {
    projectId: project.id,
    kind: 'direct',
    agentId: DevelopmentRole.Build,
    modelPreference: { model: 'fixture/wide', variant: null },
  });
  const turn = async (text: string) => {
    const start = requests.length;
    await send(id, text);
    const {
      body: { budget, cache },
    } = await t.call(getAssistantContextOp, { id });
    const main = requests[start];
    if (!main || !budget) throw new Error('Missing request or budget');
    expect(requests.slice(start)).toHaveLength(1);
    const system = main.messages.filter((m) => m.role === 'system');
    const last = main.messages.at(-1);
    expect(last?.role).toBe('user');
    return { system, tools: main.tools, user: z.string().parse(last?.content), budget, cache };
  };
  const first = await turn('amber');
  const session = t.app.services.assistant.contextSource(id).sessionId;
  const second = await turn('indigo');
  expect(first.budget.cacheMissReason).toBe(CacheMissReason.FirstTurn);
  expect(first.budget.systemHash).toMatch(/^[0-9a-f]{12}$/);
  expect(first.budget.toolsHash).toMatch(/^[0-9a-f]{12}$/);
  expect(second.budget.historyPrefixHash).toMatch(/^[0-9a-f]{12}$/);
  expect(second.budget.historyPrefixHash).not.toBe(first.budget.historyPrefixHash);
  expect(second.budget).toMatchObject({
    systemHash: first.budget.systemHash,
    toolsHash: first.budget.toolsHash,
    cacheMissReason: CacheMissReason.Stable,
  });
  expect(second.system).toEqual(first.system);
  expect(JSON.stringify(first.system)).not.toMatch(/savedamber|savedindigo|<turn_context>|time zone/);
  expect(JSON.stringify(second.tools)).toBe(JSON.stringify(first.tools));
  const names = first.tools
    .map((item) => z.object({ function: z.object({ name: z.string() }) }).parse(item).function.name)
    .filter((name) => name.startsWith(MCP_ASSISTANT_TOOL_PREFIX));
  expect(names.length).toBeGreaterThan(1);
  expect(names).toEqual([...names].sort());
  expect(first.user).toMatch(/^amber\n\n<turn_context>.*savedamberexample.*<\/turn_context>$/s);
  expect(first.user).not.toContain('savedindigo');
  expect(second.user).toMatch(/^indigo\n\n<turn_context>.*savedindigoexample.*<\/turn_context>$/s);
  expect(second.user).not.toContain('savedamber');
  expect(first.budget).toMatchObject({ cacheRead: 0, cacheWrite: 0, inputTokens: 9000, cacheHitRate: 0 });
  expect(second.budget).toMatchObject({ cacheRead: 6000, cacheWrite: 0, inputTokens: 3000, cacheHitRate: 2 / 3 });
  expect(second.cache).toMatchObject({
    requests: 2,
    cacheRead: 6000,
    cacheHitRate: 1 / 3,
    mainReason: CacheMissReason.Stable,
  });
  expect((await t.call(updateConversationOp, { id, agentId: DevelopmentRole.Readonly })).status).toBe(200);
  const role = await turn('按只读方式检查');
  expect(role.budget.cacheMissReason).toBe(CacheMissReason.SystemChanged);
  expect(role.budget.systemHash).not.toBe(second.budget.systemHash);
  expect(
    (await t.call(updateConversationOp, { id, modelPreference: { model: 'fixture/rolling', variant: null } })).status,
  ).toBe(200);
  const switched = await turn('重新核对');
  expect(switched.budget.cacheMissReason).toBe(CacheMissReason.ModelChanged);
  expect(t.app.services.assistant.contextSource(id).sessionId).toBe(session);
  expect((await t.call(insightsSummaryOp, { period: 'today' })).body.cache?.cacheRead).toBeGreaterThanOrEqual(6000);
});
