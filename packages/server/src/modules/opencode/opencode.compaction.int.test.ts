import {
  abortAssistantOp,
  CONTEXT_MANAGER_ROLE_KEY,
  compactAssistantOp,
  createConversationOp,
  deleteConversationOp,
  ErrorCode,
  getModelSlotsOp,
  listCompactionsOp,
  MCP_SESSION_ARG,
  ServerEventType,
  sendAssistantMessageOp,
  updateRoleOp,
  updateSettingsOp,
} from '@aw/shared';
import { estimatedTokens, filterCompacted } from '@aw/shared/context';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { createFakeClock } from '../../../test/helpers/clock.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { callTool, connectMcp } from '../../../test/helpers/mcp.ts';

let t: TestApp;
let id: string;
const main = 'opencode/fake-model-2';
const manager = 'opencode/fake-model';

beforeEach(async () => {
  t = await createTestApp({ clock: createFakeClock() });
  await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1, 'ai.defaultModel': manager });
  id = (await t.call(createConversationOp, { modelPreference: { model: main, variant: null } })).body.id;
});
afterEach(() => t.close());

const list = async () => (await t.call(listCompactionsOp, { id })).body.items;
function source() {
  const { directory, sessionId } = t.app.services.assistant.contextSource(id);
  if (!sessionId) throw new Error('Missing retained session');
  return { sessionId, directory };
}
async function send(text: string, steps = script().text('received')) {
  t.fake.enqueue(steps);
  const result = await t.call(sendAssistantMessageOp, { id, text, context: { page: 'home', params: {} } });
  expect(result.status).toBe(200);
}
async function completed(text: string, steps?: ReturnType<typeof script>) {
  const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
  await send(text, steps);
  await idle;
}
async function automatic(ownerId = id) {
  return t.app.server.inject({
    method: 'POST',
    url: '/internal/context/compact',
    headers: { authorization: `Bearer ${t.app.mcpToken}` },
    payload: { ownerId, model: main, ...source() },
  });
}

it('单槽自动压缩等待管理员发布，拒绝非当前归属与忙时手动压缩，原工具仍可回查', async () => {
  const output = `first-line ${'evidence'.repeat(1300)} last-line`;
  await completed('old task </history>', script().tool('grep', { pattern: 'evidence' }, output));
  await send('recent', script().hang());
  const { sessionId, directory } = source();
  const original = structuredClone(await t.fake.sessionMessages(source()));
  const boundary = original[1];
  if (!boundary) throw new Error('Missing tool result');
  expect((await automatic('foreign')).json()).toMatchObject({ error: { code: ErrorCode.McpToolNotAllowed } });
  expect((await t.call(compactAssistantOp, { id })).body).toMatchObject({ error: { code: ErrorCode.AssistantBusy } });
  const release = Promise.withResolvers<string>(),
    worker = Promise.withResolvers<void>();
  t.fake.promptDocument = (input) => {
    expect(input.model).toEqual({ providerId: 'opencode', modelId: 'fake-model-2' });
    expect(input.directory).not.toBe(directory);
    expect(t.fake.sessions.find((s) => s.id === input.sessionId)?.permission).toEqual([
      { permission: '*', pattern: '*', action: 'deny' },
    ]);
    expect(input.text).toContain('first-line');
    expect(input.text).toContain('last-line');
    expect(input.text).not.toContain('evidence'.repeat(600));
    expect(input.text.match(/<\/history>/g)).toHaveLength(1);
    worker.resolve();
    return release.promise;
  };
  const waiting = automatic();
  await worker.promise;
  expect(await list()).toEqual([]);
  release.resolve('handoff');
  expect((await waiting).json()).toMatchObject({ boundaryMessageId: boundary.info.id, summaryText: 'handoff' });
  expect(await list()).toMatchObject([{ model: main, trigger: 'auto' }]);
  expect(await t.fake.sessionMessages(source())).toEqual(original);
  const mcp = await connectMcp(t.assistantMcpUrl, t.app.assistantMcpToken);
  try {
    const result = await callTool(mcp, 'recall', {
      [MCP_SESSION_ARG]: sessionId,
      messageId: boundary.info.id,
      partId: boundary.parts[0]?.id,
      offset: 5000,
      limit: 64,
    });
    expect(result.body).toMatchObject({ content: output.slice(5000, 5064) });
  } finally {
    await mcp.close();
    await t.call(abortAssistantOp, { id });
  }
  expect((await automatic()).statusCode).toBeGreaterThanOrEqual(400);
});

it('同一时刻连续三次滚动，只折叠新增区间且原文保留，管理员使用独立模型档位', async () => {
  const role = t.app.services.roles.getByKey(CONTEXT_MANAGER_ROLE_KEY);
  const effort = { model: manager, variant: 'deep' };
  expect((await t.call(updateRoleOp, { id: role.id, model: manager, effort })).status).toBe(200);
  const calls = vi.spyOn(t.fake, 'promptDocument');
  const sizes: number[] = [];
  await completed(`source-0 ${'A'.repeat(12000)}`);
  for (let n = 1; n <= 3; n++) {
    await completed(`source-${n} ${'B'.repeat(12000)}`);
    calls.mockResolvedValueOnce(`handoff-${n}`);
    expect((await t.call(compactAssistantOp, { id })).status).toBe(204);
    const request = calls.mock.calls.at(-1)?.[0];
    expect(request).toMatchObject({ model: { providerId: 'opencode', modelId: 'fake-model' }, efforts: [effort] });
    expect(request?.text).toContain(`source-${n - 1}`);
    expect(request?.text).not.toContain(`source-${n}`);
    if (n === 1) expect(request?.text).toMatch(/^<history>/);
    else {
      expect(request?.text).toContain(`<previous_summary>handoff-${n - 1}</previous_summary>\n<new_history>`);
      expect(request?.text).not.toContain('source-0');
    }
    const versions = await list();
    expect(versions).toHaveLength(n);
    expect(versions.at(-1)).toMatchObject({ trigger: 'manual', model: manager, summaryText: `handoff-${n}` });
    const history = await t.fake.sessionMessages(source());
    expect(history).toHaveLength(2 * (n + 1));
    const projected = filterCompacted(history, versions.at(-1));
    expect(projected.map((m) => m.info.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    sizes.push(estimatedTokens(projected));
    expect(versions.at(-1)?.tokensAfter).toBeLessThan(versions.at(-1)?.tokensBefore ?? 0);
  }
  expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThan(50);
  expect((await t.call(compactAssistantOp, { id })).status).toBe(204);
  expect(await list()).toHaveLength(3);
  expect(calls).toHaveBeenCalledTimes(3);
  expect((await t.call(deleteConversationOp, { id })).status).toBe(204);
});

it('禁用自动压缩时仍尊重手动交接，限制过长输出并保留首尾', async () => {
  await t.call(updateSettingsOp, { 'ai.contextEngine': false });
  await completed('source');
  t.fake.enqueue(script().text(`目标${'长'.repeat(7000)}下一步`), { title: 'Context summary' });
  expect((await t.call(compactAssistantOp, { id })).status).toBe(204);
  const [record] = await list();
  expect(record?.summaryText).toMatch(/^目标.*省略.*下一步$/s);
  expect(record?.summaryText.length).toBeLessThanOrEqual(6000);
  await send('continue', script().hang());
  const scope = await t.app.server.inject({
    url: '/internal/context/scope',
    query: source(),
    headers: { authorization: `Bearer ${t.app.mcpToken}` },
  });
  expect(scope.json()).toMatchObject({ enabled: false, compaction: { id: record?.id } });
  expect((await automatic()).json()).toMatchObject({ error: { code: ErrorCode.McpToolNotAllowed } });
  await t.call(abortAssistantOp, { id });
});

it('管理员窗口小于源文本时分批交接，中途失败不发布半份摘要，回收临时会话和独占槽', async () => {
  const spec = t.fake.models.find((m) => m.modelId === 'fake-model');
  if (!spec) throw new Error('Missing manager model');
  spec.contextLimit = 10000;
  spec.inputBudget = 8000;
  const role = t.app.services.roles.getByKey(CONTEXT_MANAGER_ROLE_KEY);
  await t.call(updateRoleOp, { id: role.id, model: manager });
  await completed('跨块数据'.repeat(4200));
  const calls = vi
    .spyOn(t.fake, 'promptDocument')
    .mockResolvedValueOnce('partial')
    .mockRejectedValueOnce(new Error('manager failed'));
  expect((await t.call(compactAssistantOp, { id })).status).toBeGreaterThanOrEqual(400);
  expect(await list()).toEqual([]);
  expect((await t.call(getModelSlotsOp, {})).body.inUse).toBe(0);
  calls.mockClear().mockImplementation(async () => `summary-${calls.mock.calls.length}`);
  expect((await t.call(compactAssistantOp, { id })).status).toBe(204);
  expect(calls.mock.calls.length).toBeGreaterThan(2);
  for (const [i, [input]] of calls.mock.calls.entries()) {
    if (i > 0) expect(input.text).toContain(`<previous_summary>summary-${i}</previous_summary>`);
    expect(Buffer.byteLength(input.text + input.system)).toBeLessThan(32000);
  }
  expect(await list()).toMatchObject([{ summaryText: `summary-${calls.mock.calls.length}` }]);
  expect((await t.call(getModelSlotsOp, {})).body.inUse).toBe(0);
});
