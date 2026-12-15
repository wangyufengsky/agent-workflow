import {
  AssistantPage,
  compactAssistantOp,
  createAssistantContinuationOp,
  createConversationOp,
  getAssistantContextOp,
  ServerEventType,
  sendAssistantMessageOp,
  updateSettingsOp,
} from '@aw/shared';
import { type Messages, projectWindow } from '@aw/shared/context';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';

import { settleSummary } from '../../../test/helpers/summary-events.ts';

const main = 'opencode/fake-model',
  manager = 'opencode/fake-model-2';
let t: TestApp;
let id: string, sessionId: string, directory: string;
const answer = '联调冻结，禁止修改';
const result = JSON.stringify({ version: 1, items: [{ kind: 'constraint', ref: 'm2p1', quote: answer }] });
const receipt = {
  sent: ['root', 'm2', 'm3', 'm4', 'latest'],
  folded: [],
  protected: ['root', 'latest'],
  anchor: null,
  summaryText: null,
  summarized: [],
};
const budget = {
  before: 11000,
  after: 9500,
  limit: 12000,
  model: main,
  systemTokens: 100,
  toolTokens: 100,
  dialogueTokens: 9300,
  toolOutputTokens: 0,
  summaryTokens: 0,
  mediaTokens: 0,
  externalTokens: 0,
  outputReserve: 3000,
  bytesPerToken: 3,
  calibrated: false,
  cacheRead: 0,
  overBudgetWarning: false,
  receipt,
};
let history: Messages;
const headers = () => ({ authorization: 'Bearer ' + t.app.mcpToken });
const report = (patch: Record<string, unknown> = {}) =>
  t.app.server.inject({
    method: 'POST',
    url: '/internal/context/budget',
    headers: headers(),
    payload: { ...budget, ownerId: id, sessionId, directory, requestId: 'latest', ...patch },
  });
const scope = async () =>
  (
    await t.app.server.inject({
      url: '/internal/context/scope',
      method: 'GET',
      headers: headers(),
      query: { sessionId, directory },
    })
  ).json();
const detail = async () => (await t.call(getAssistantContextOp, { id })).body;
const say = async (key = id) =>
  t.call(sendAssistantMessageOp, { id: key, text: '继续', context: { page: AssistantPage.Home, params: {} } });
function entry(sessionID: string, id: string, role: string, text: string) {
  return {
    info: {
      role,
      id,
      sessionID,
      time: { completed: 10 },
      tokens: { input: 500, output: 50, cache: { read: 0, write: 0 } },
    },
    parts: [{ id: 'p' + id, messageID: id, sessionID, type: 'text', text }],
  } as unknown as Messages[number];
}
function hold() {
  const done = Promise.withResolvers<{ error: undefined }>();
  vi.spyOn(t.fake, 'promptAssistant').mockImplementationOnce(() => ({
    accepted: Promise.resolve(),
    started: Promise.resolve(),
    isRunning: async () => true,
    completed: done.promise,
  }));
  return async () => {
    const ended = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
    done.resolve({ error: undefined });
    await ended;
  };
}
let finish: () => Promise<void>;
beforeEach(async () => {
  t = await createTestApp();
  await t.call(updateSettingsOp, {
    'scheduler.maxConcurrentAttempts': 1,
    'ai.defaultModel': main,
    'ai.contextSummaryModel': manager,
  });
  id = (await t.call(createConversationOp, {})).body.id;
  finish = hold();
  expect((await say()).status).toBe(200);
  const source = t.app.services.assistant.contextSource(id);
  if (!source.sessionId) throw new Error('Missing physical session');
  sessionId = source.sessionId;
  directory = source.directory;
  history = [
    entry(sessionId, 'root', 'user', '核对资料'),
    entry(sessionId, 'm2', 'assistant', answer + '。仅作为历史依据。'.repeat(600)),
    entry(sessionId, 'm3', 'user', '再看'),
    entry(sessionId, 'm4', 'assistant', '近期回复'),
    entry(sessionId, 'latest', 'user', '更正，仍然禁止写入'),
  ];
  vi.spyOn(t.fake, 'sessionMessages').mockImplementation(async (s) => (s.sessionId === sessionId ? history : []));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await t.close();
});
it('单槽合并预算意图，前台优先，按实际目录选定无工具角色，下一轮才采用，撤销来源后不可继续使用', async () => {
  let permission: unknown;
  const generated = vi.spyOn(t.fake, 'promptDocument').mockImplementation(async (input) => {
    permission = t.fake.sessions.find((s) => s.id === input.sessionId)?.permission;
    input.onUsage?.({ input: 3122, output: 64 }, 0.014);
    return result;
  });
  await report({ after: 100 });
  expect((await detail()).management?.events).toEqual([]);
  for (let i = 0; i < 4; i++) expect((await report()).statusCode).toBe(200);
  expect(generated).not.toHaveBeenCalled();
  expect((await detail()).management?.events[0]).toMatchObject({ status: 'queued', model: manager });
  const other = (await t.call(createConversationOp, {})).body.id;
  t.fake.enqueue(script().text('先处理前台'));
  const next = waitForEvent(
    t.app.events,
    ServerEventType.AssistantUpdated,
    (c) => c.id === other && !c.busy && c.usage.latest !== null,
  );
  await say(other);
  await finish();
  await next;
  await settleSummary(t, id);
  expect((await detail()).summary?.summaryText).toContain(answer);
  expect(generated).toHaveBeenCalledTimes(1);
  const input = generated.mock.calls[0]?.[0];
  expect(input).toMatchObject({
    agent: 'aw-context-manager',
    model: { providerId: 'opencode', modelId: 'fake-model-2' },
  });
  expect(t.fake.sessions.some((s) => s.id === input?.sessionId)).toBe(false);
  expect(permission).toEqual([{ permission: '*', pattern: '*', action: 'deny' }]);
  expect((await detail()).management?.events[0]).toMatchObject({
    status: 'generated',
    inputTokens: 3122,
    outputTokens: 64,
    cost: 0.014,
    model: manager,
  });
  await t.call(updateSettingsOp, { 'network.offline': true });
  expect((await detail()).management?.events[0]).toMatchObject({ inputTokens: 3122, outputTokens: 64, cost: null });
  await t.call(updateSettingsOp, { 'network.offline': false });
  expect((await detail()).management?.events[0]?.cost).toBe(0.014);
  const finishNext = hold();
  const req = await say();
  expect(req.status).toBe(200);
  const scoped = await scope();
  const saved = scoped.summary;
  expect(
    saved,
    JSON.stringify({
      scoped: Object.keys(scoped),
      events: (await detail()).management?.events.map((e) => e.reason ?? e.status),
    }),
  ).toBeDefined();
  const window = projectWindow(history, 12000, 'agent-workflow-app_recall', saved);
  expect(window.receipt.anchor).toBe('m2');
  expect(window.projected.map((m) => m.info.id)).toContain('latest');
  expect(window.projected.at(-1)?.parts[0]).toMatchObject({ text: '更正，仍然禁止写入' });
  await report({ receipt: window.receipt, after: 4000, requestId: 'again' });
  expect((await detail()).management?.events[0]).toMatchObject({ status: 'applied', before: 11000, after: 4000 });
  history[1] = entry(sessionId, 'm2', 'assistant', '撤销来源');
  expect((await scope()).summary).toBeUndefined();
  expect((await detail()).summary).toBeNull();
  await finishNext();
});
it('指定模型不可用时保留原文，不静默回退，不唤醒主会话', async () => {
  const worker = vi.spyOn(t.fake, 'promptDocument');
  await t.call(updateSettingsOp, { 'ai.contextSummaryModel': 'missing/manager' });
  await report();
  await finish();
  await settleSummary(t, id);
  expect((await detail()).management?.events[0]).toMatchObject({
    status: 'rejected',
    reason: 'model_unavailable',
    model: 'missing/manager',
  });
  expect(worker).not.toHaveBeenCalled();
  expect((await detail()).summary).toBeNull();
});
it('关闭引擎会取消管理员，保留选择，迟到回复不得复活', async () => {
  const pending = Promise.withResolvers<string>();
  const started = Promise.withResolvers<void>();
  const worker = vi.spyOn(t.fake, 'promptDocument').mockImplementationOnce(() => {
    started.resolve();
    return pending.promise;
  });
  await report();
  await finish();
  await started.promise;
  const changed = await t.call(updateSettingsOp, { 'ai.contextEngine': false });
  expect(changed.body['ai.contextSummaryModel']).toBe(manager);
  expect(worker.mock.calls[0]?.[0].signal?.aborted).toBe(true);
  pending.resolve(result);
  await settleSummary(t, id);
  expect((await detail()).management?.events[0]).toMatchObject({ status: 'invalidated' });
  expect((await detail()).summary).toBeNull();
});

async function seed() {
  vi.spyOn(t.fake, 'promptDocument').mockResolvedValue(result);
  await report();
  await finish();
  await settleSummary(t, id);
  expect((await detail()).summary).toBeTruthy();
}
it('接续详情和浏览原文排除秘密、隐藏推理，回查撤销后不再显示或投影存量候选', async () => {
  const secret = 'Bearer abcdef123456-secret';
  history.splice(2, 0, entry(sessionId, 'private', 'user', secret));
  const row = history[1];
  if (!row) throw new Error('Missing history');
  row.parts.push({
    id: 'hidden',
    messageID: 'm2',
    sessionID: sessionId,
    type: 'reasoning',
    text: 'private hidden reasoning',
    time: { start: 1, end: 2 },
  });
  await seed();
  const old = (await scope()).summary;
  const next = hold();
  await say();
  await report({
    receipt: projectWindow(history, 12000, 'agent-workflow-app_recall', old).receipt,
    after: 1000,
    requestId: 'more',
  });
  await next();
  const before = await detail();
  expect(JSON.stringify(before)).not.toContain('private hidden reasoning');
  expect(JSON.stringify(before)).not.toContain(secret);
  expect(before.management?.references).toHaveLength(1);
  vi.spyOn(t.fake, 'sessionRules').mockResolvedValue([{ permission: '*', pattern: '*', action: 'deny' }]);
  const after = await detail();
  expect(after.management?.references).toEqual([]);
  expect(after.summary).toBeNull();
  expect(after.messages.some((m) => m.projectedPreview?.includes('[AW prior work]'))).toBe(false);
  expect((await scope()).summary).toBeUndefined();
});
it('原生压缩记录真实方式，失败保留旧候选，成功才清理', async () => {
  await seed();
  vi.spyOn(t.fake, 'summarizeSession').mockRejectedValueOnce(new Error('rejected by provider'));
  expect((await t.call(compactAssistantOp, { id })).status).toBeGreaterThanOrEqual(400);
  const failed = await detail();
  expect(failed.manual).toBe('ready');
  expect(failed.summary).toBeTruthy();
  expect(failed.management?.events[0]).toMatchObject({ status: 'failed', reason: 'manual', model: main });
  expect((await t.call(compactAssistantOp, { id })).status).toBe(204);
  const done = await detail();
  expect(done.summary).toBeNull();
  expect(done.management?.events[0]).toMatchObject({ status: 'native', reason: 'manual', model: main });
});
it('分叉时取消仍在运行的候选，子会话没有旧授权、来源或投递权', async () => {
  const active = Promise.withResolvers<AbortSignal | undefined>();
  const back = Promise.withResolvers<string>();
  vi.spyOn(t.fake, 'promptDocument').mockImplementationOnce((input) => {
    active.resolve(input.signal);
    return back.promise;
  });
  await report();
  await finish();
  const signal = await active.promise;
  const child = await t.call(createAssistantContinuationOp, { id, requestId: crypto.randomUUID(), attachmentIds: [] });
  expect(child.status).toBe(201);
  expect(signal?.aborted).toBe(true);
  back.resolve(result);
  await settleSummary(t, id);
  expect((await detail()).summary).toBeNull();
  expect((await t.call(getAssistantContextOp, { id: child.body.id })).body.management?.references).toEqual([]);
});

it('不同供应商仅在项目局部出现时拒绝，不转发任何正文；设置不接受带凭据的地址', async () => {
  const sample = t.fake.models[0];
  if (!sample) throw new Error('Missing fixture');
  t.fake.projectModels.set(directory, [{ ...sample, providerId: 'secondary', modelId: 'local' }]);
  const tool = vi.spyOn(t.fake, 'promptDocument');
  await t.call(updateSettingsOp, { 'ai.contextSummaryModel': 'secondary/local' });
  await report();
  await finish();
  await settleSummary(t, id);
  expect((await detail()).management?.events[0]).toMatchObject({
    status: 'rejected',
    reason: 'destination_not_allowed',
  });
  expect(tool).not.toHaveBeenCalled();
  for (const unsafe of [
    'https://example.invalid/model',
    'provider/user:pass@example.invalid/model',
    'provider/model?token=private',
  ]) {
    expect((await t.call(updateSettingsOp, { 'ai.contextSummaryModel': unsafe })).status).toBe(400);
  }
});
it('管理员中途让出单槽后保留一次需求，前台先完成，被打断的旧回复不能覆盖新候选', async () => {
  const active = Promise.withResolvers<AbortSignal | undefined>();
  const late = Promise.withResolvers<string>();
  const worker = vi
    .spyOn(t.fake, 'promptDocument')
    .mockResolvedValue(result)
    .mockImplementationOnce((input) => {
      active.resolve(input.signal);
      return late.promise;
    });
  await report();
  await finish();
  const signal = await active.promise;
  const other = (await t.call(createConversationOp, {})).body.id;
  t.fake.enqueue(script().text('先完成'));
  const idle = waitForEvent(
    t.app.events,
    ServerEventType.AssistantUpdated,
    (r) => r.id === other && !r.busy && r.usage.latest !== null,
  );
  await say(other);
  await idle;
  expect(signal?.aborted).toBe(true);
  await settleSummary(t, id);
  expect(worker).toHaveBeenCalledTimes(2);
  late.resolve(JSON.stringify({ version: 1, items: [{ kind: 'fact', ref: 'm2p1', quote: '联调冻结' }] }));
  const current = await detail();
  expect(current.management?.references[0]?.quote).toBe(answer);
  expect(current.management?.events.filter((e) => e.status === 'generated')).toHaveLength(1);
});
