import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  AssistantPage,
  compactAssistantOp,
  createAssistantContinuationOp,
  createConversationOp,
  getAssistantContextOp,
  readSummarySourceOp,
  ServerEventType,
  sendAssistantMessageOp,
  updateSettingsOp,
} from '@aw/shared';
import { type Messages, prefixDigest } from '@aw/shared/context';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { settleSummary } from '../../../test/helpers/summary-events.ts';
import { handoffWindow, recordWindow, windowScope } from '../../../test/helpers/window.ts';

const main = 'opencode/fake-model',
  manager = 'opencode/fake-model-2';
let t: TestApp;
let id: string, sessionId: string, directory: string;
const answer = '联调冻结，禁止修改';
const result = JSON.stringify({ handoff: answer + '，后续仅核对资料，等待用户确认。' });
let history: Messages;
const headers = () => ({ authorization: 'Bearer ' + t.app.mcpToken });
const report = (warm = true) => recordWindow(t, { sessionId, directory }, 200, false, warm);
const scope = async () => (await windowScope(t, directory, sessionId)).json();
const detail = async () => (await t.call(getAssistantContextOp, { id })).body;
const say = async (key = id) =>
  t.call(sendAssistantMessageOp, { id: key, text: '继续', context: { page: AssistantPage.Home, params: {} } });
function entry(sessionID: string, id: string, role: string, text: string, partId = 'p' + id) {
  return {
    info: {
      role,
      id,
      sessionID,
      time: { completed: 10 },
      tokens: { input: 500, output: 50, cache: { read: 0, write: 0 } },
    },
    parts: [{ id: partId, messageID: id, sessionID, type: 'text', text }],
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
  vi.spyOn(t.app.services.assistant, 'userInputs').mockReturnValue(['root', 'm3', 'latest', 'm7']);
  vi.spyOn(t.fake, 'promptDocument').mockResolvedValue(result);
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
    input.onUsage?.({ input: 3122, output: 64, cache: { read: 128, write: 96 } }, 0.014, 'stop');
    return result;
  });
  await report(false);
  expect((await detail()).management?.events).toEqual([]);
  for (let i = 0; i < 4; i++) await report();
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
  expect((await detail()).management?.events.find((e) => e.status === 'generated')).toMatchObject({
    status: 'generated',
    inputTokens: 3122,
    cacheRead: 128,
    cacheWrite: 96,
    outputTokens: 64,
    cost: 0.014,
    model: manager,
  });
  await t.call(updateSettingsOp, { 'network.offline': true });
  expect((await detail()).management?.events.find((e) => e.status === 'generated')).toMatchObject({
    inputTokens: 3122,
    cacheRead: 128,
    cacheWrite: 96,
    outputTokens: 64,
    cost: null,
  });
  await t.call(updateSettingsOp, { 'network.offline': false });
  expect((await detail()).management?.events.find((e) => e.status === 'generated')?.cost).toBe(0.014);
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
  expect(scoped.checkpoint).toMatchObject({ last: 'latest', through: 5 });
  expect((await detail()).management?.applied).toBe(false);
  await report(false);
  expect((await detail()).management?.events[0]).toMatchObject({ status: 'applied', before: 9100, after: 8000 });
  expect((await detail()).management?.applied).toBe(true);
  await report(false);
  expect((await detail()).management?.events.filter((e) => e.status === 'applied')).toHaveLength(1);
  history[1] = entry(sessionId, 'm2', 'assistant', '撤销来源');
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
  const root = entry(sessionId, 'msg_root', 'user', '核对资料');
  history[0] = root;
  vi.mocked(t.app.services.assistant.userInputs).mockReturnValue(['msg_root', 'msg_mixed', 'latest']);
  const user = root.parts[0];
  if (user?.type !== 'text') throw new Error('Missing user input');
  user.id = 'prt_root';
  const prefix = 'WORKSPACE_UPDATE\n';
  user.metadata = { awUserRange: { start: prefix.length, end: prefix.length + user.text.length } };
  user.text = prefix + user.text + '\nATTACHMENT_NOTE';
  history[2] = entry(
    sessionId,
    'msg_mixed',
    'user',
    'Do not write. Token=DUMMY_REVIEW. Wait for approval.',
    'prt_mixed',
  );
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
  const next = hold();
  await say();
  await report(false);
  const before = await detail();
  vi.spyOn(t.fake, 'sessionMessage').mockImplementation(async ({ messageId }) =>
    history.find((m) => m.info.id === messageId),
  );
  const original = await t.call(readSummarySourceOp, {
    id,
    messageId: root.info.id,
    partId: user.id,
    offset: 0,
    limit: 512,
  });
  expect(original.status).toBe(200);
  expect.soft(original.body.content).toBe('核对资料');
  expect.soft(before.messages.find((m) => m.id === root.info.id)?.preview).toBe('核对资料');
  const mixed = before.messages.find((m) => m.id === 'msg_mixed');
  expect(mixed?.sources).toEqual(['prt_mixed']);
  const publicSource = await t.call(readSummarySourceOp, {
    id,
    messageId: 'msg_mixed',
    partId: 'prt_mixed',
    offset: 0,
    limit: 512,
  });
  expect(publicSource.status).toBe(200);
  for (const shown of [
    mixed?.preview,
    publicSource.body.content,
    vi.mocked(t.fake.promptDocument).mock.calls[0]?.[0].text,
  ]) {
    expect(shown).toContain('Do not write.');
    expect(shown).toContain('Wait for approval.');
    expect(shown).not.toContain('DUMMY_REVIEW');
  }
  expect.soft(JSON.stringify(before)).not.toContain('WORKSPACE_UPDATE');
  expect(JSON.stringify(before)).not.toContain('private hidden reasoning');
  expect(JSON.stringify(before)).not.toContain(secret);
  expect(before.summary?.summaryText).toContain(answer);
  expect(before.management?.applied).toBe(true);
  vi.spyOn(t.fake, 'sessionRules').mockResolvedValue([{ permission: '*', pattern: '*', action: 'deny' }]);
  const after = await detail();
  expect(after.management?.applied).toBe(false);
  expect(after.summary).toBeNull();
  expect(after.messages.some((m) => m.projectedPreview?.includes('[AW prior work]'))).toBe(false);
  expect((await scope()).summary).toBeUndefined();
  await next();
});
it('原生压缩记录真实方式，失败保留旧候选，成功才清理', async () => {
  await seed();
  await t.call(updateSettingsOp, { 'ai.contextEngine': false });
  vi.spyOn(t.fake, 'summarizeSession').mockRejectedValueOnce(new Error('rejected by provider'));
  expect((await t.call(compactAssistantOp, { id })).status).toBeGreaterThanOrEqual(400);
  await t.call(updateSettingsOp, { 'ai.contextEngine': true });
  const failed = await detail();
  expect(failed.manual).toBe('ready');
  expect(failed.summary).toBeTruthy();
  expect(failed.management?.events[0]).toMatchObject({ status: 'failed', reason: 'manual', model: main });
  await t.call(updateSettingsOp, { 'ai.contextEngine': false });
  expect((await t.call(compactAssistantOp, { id })).status).toBe(204);
  await t.call(updateSettingsOp, { 'ai.contextEngine': true });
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
  expect((await t.call(getAssistantContextOp, { id: child.body.id })).body.summary).toBeNull();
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
it('预热让出唯一槽位后不得自动重试，迟到回复不能覆盖下一次主动压缩的结果', async () => {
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
  expect(worker).toHaveBeenCalledTimes(1);
  expect((await detail()).summary).toBeNull();
  expect((await t.call(compactAssistantOp, { id })).status).toBe(204);
  expect(worker).toHaveBeenCalledTimes(2);
  late.resolve(JSON.stringify({ handoff: '这份过时的摘要不能替换当前版本。' }));
  const current = await detail();
  expect(current.summary?.summaryText).toContain(answer);
  expect(current.management?.events.filter((e) => e.status === 'generated')).toHaveLength(1);
});

it('K03 受管手动压缩同一代只调用一次模型，没有新的历史时不重复发布', async () => {
  await finish();
  const native = vi.spyOn(t.fake, 'summarizeSession');
  const sent = t.fake.prompts.length;
  const attempts = await Promise.all([t.call(compactAssistantOp, { id }), t.call(compactAssistantOp, { id })]);
  expect(attempts.map((r) => r.status)).toEqual([204, 204]);
  const first = await detail();
  expect(first.management?.checkpoint).toMatchObject({ generation: 1, through: 5, stage: 'committed', last: 'latest' });
  expect(first.management?.applied).toBe(false);
  expect((await t.call(compactAssistantOp, { id })).status).toBe(204);
  const after = await detail();
  expect(after.management?.checkpoint).toMatchObject({ generation: 1, stage: 'committed', reason: 'no_new_history' });
  expect(after.management?.events.filter((e) => e.status === 'committed')).toHaveLength(1);
  // 超窗失败可能只留下空的回复，不能把空壳当作新的交接材料。
  history.push({ ...entry(sessionId, 'failed', 'assistant', ''), parts: [] });
  expect((await t.call(compactAssistantOp, { id })).status).toBe(204);
  expect((await detail()).management?.checkpoint).toMatchObject({
    generation: 1,
    through: 5,
    reason: 'no_new_history',
  });
  expect(after.compactionRequests).toBe(0);
  expect(native).not.toHaveBeenCalled();
  expect(t.fake.promptDocument).toHaveBeenCalledTimes(1);
  expect(first.summary?.summaryText).toContain(answer);
  expect(t.fake.prompts).toHaveLength(sent);
});

it('K08 K12 未确认的发送幂等，不把下一步预算或阻断冒充实测，进程重启后标识不变', async () => {
  const sent = await recordWindow(t, { sessionId, directory, messageId: 'root' }, 200);
  const reserved = await recordWindow(t, { sessionId, directory, messageId: 'latest' }, null);
  const requestId = reserved.snapshot.window.requestId;
  const verify = async () => {
    const d = await detail();
    expect(d.budget?.window).toMatchObject({ delivery: 'prepared', requestId });
    expect(d.lastSent?.window).toMatchObject({ delivery: 'sent', requestId: sent.snapshot.window.requestId });
    expect(d.messages.filter((m) => m.sent).map((m) => m.id)).toEqual(['root']);
    expect(d.measuredInput).toBeNull();
  };
  await verify();
  const duplicate = () =>
    t.app.server.inject({ method: 'POST', url: '/internal/context/reserve', headers: headers(), payload: reserved });
  expect((await duplicate()).statusCode).toBeGreaterThanOrEqual(400);
  await finish();
  for (let i = 0; i < 2; i++) {
    const { dataDir, fake } = t;
    await t.close();
    t = await createTestApp({ dataDir, fake });
    await verify();
    const late = await t.app.server.inject({
      method: 'POST',
      url: '/internal/context/received',
      headers: headers(),
      payload: { sessionId, requestId, status: 200 },
    });
    expect(late.json()).toEqual({ accepted: false });
  }
});

it.each(['correction', 'deletion', 'append', 'revoked', 'abort'])(
  'K08 手动读取和发布之间出现 %s，不发布过时来源',
  async (action) => {
    await finish();
    const ready = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    vi.mocked(t.fake.sessionMessages).mockImplementationOnce(async () => {
      const stale = structuredClone(history);
      ready.resolve();
      await release.promise;
      return stale;
    });
    const pending = t.call(compactAssistantOp, { id });
    await ready.promise;
    if (action === 'correction') history[2] = entry(sessionId, 'm3', 'user', '更正，不授权');
    if (action === 'deletion') history.splice(2, 1);
    if (action === 'append') history.push(entry(sessionId, 'm6', 'assistant', '新增证据'));
    if (action === 'revoked') t.app.services.assistant.update({ id, archived: true });
    if (action === 'abort') await t.app.services.assistant.abort(id);
    release.resolve();
    const response = await pending;
    const state = (await detail()).management?.checkpoint;
    if (action === 'append') {
      expect(response.status).toBe(204);
      expect(state).toMatchObject({ last: 'latest', through: 5 });
      expect(t.fake.promptDocument).toHaveBeenCalledTimes(1);
      expect((await t.call(compactAssistantOp, { id })).status).toBe(204);
      expect((await detail()).management?.checkpoint).toMatchObject({ generation: 2, last: 'm6', through: 6 });
      const packet = JSON.parse(vi.mocked(t.fake.promptDocument).mock.calls[1]?.[0].text ?? '{}');
      expect(packet.history.map((r: { messageId: string }) => r.messageId)).toEqual(['m6']);
    } else {
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(state?.through ?? 0).toBe(0);
    }
    const raw = new DatabaseSync(join(t.dataDir, 'app.db'), { readOnly: true });
    try {
      expect(raw.prepare('SELECT count(*) AS n FROM context_window_index WHERE session_id=?').get(sessionId)?.n).toBe(
        action === 'append' ? 6 : 0,
      );
    } finally {
      raw.close();
    }
  },
);

it.each(['checksum', 'index'])('K08 %s 损坏后从现存完整历史重建并继续增量，水位和回查坐标同代', async (fault) => {
  await finish();
  expect((await t.call(compactAssistantOp, { id })).status).toBe(204);
  const raw = new DatabaseSync(join(t.dataDir, 'app.db'));
  try {
    raw
      .prepare(
        fault === 'checksum'
          ? "UPDATE context_windows SET checkpoint='{' WHERE session_id=?"
          : 'DELETE FROM context_window_index WHERE session_id=? AND seq=2',
      )
      .run(sessionId);
    history.push(entry(sessionId, 'm6', 'assistant', '后续'));
    expect((await t.call(compactAssistantOp, { id })).status).toBe(204);
    expect((await detail()).management?.checkpoint).toMatchObject({ generation: 2, through: 6, last: 'm6' });
    const read = () =>
      raw
        .prepare('SELECT seq FROM context_window_index WHERE session_id=? ORDER BY seq')
        .all(sessionId)
        .map((e) => e.seq);
    expect(read()).toEqual([1, 2, 3, 4, 5, 6]);
    history.push(entry(sessionId, 'm7', 'user', '继续核验'));
    expect((await t.call(compactAssistantOp, { id })).status).toBe(204);
    expect(read()).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect((await detail()).management?.checkpoint).toMatchObject({ generation: 3, through: 7 });
  } finally {
    raw.close();
  }
});

it('K01 原持有者已退出或目录不符时拒绝读取并发送，不能降级成内部无状态请求', async () => {
  const source = (path: string) =>
    t.app.server.inject({
      method: 'GET',
      url: '/internal/context/window',
      headers: headers(),
      query: { sessionId, directory: path, userId: 'latest' },
    });
  const current = (await source(directory)).json();
  expect(current).toMatchObject({ kind: 'assistant', ownerId: id });
  expect(current.permittedTools).toContain('agent-workflow-app_recall');
  expect(current.permittedTools).not.toContain('agent-workflow-app_check_session_task');
  expect.soft((await source(directory + '/other')).statusCode).toBeGreaterThanOrEqual(400);
  await finish();
  expect((await source(directory)).statusCode).toBeGreaterThanOrEqual(400);
});

it('K08 大存量的坐标只在服务端提交，错误的前缀、缺页和陈旧代不得推进水位', async () => {
  const long = Array.from({ length: 513 }, (_, i) => entry(sessionId, 'old' + i, 'assistant', '私有合成正文' + i));
  history = [...long, entry(sessionId, 'latest', 'user', '继续')];
  const { epoch, generation } = await scope();
  const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
  const commit = (digest: string) =>
    t.app.server.inject({
      method: 'POST',
      url: '/internal/context/handoff',
      headers: headers(),
      payload: { epoch, parent: generation, directory, sessionId, primary: main, through: long.length, digest },
    });
  expect((await commit('a'.repeat(64))).statusCode).toBeGreaterThanOrEqual(400);
  expect(t.fake.promptDocument).not.toHaveBeenCalled();
  const digest = prefixDigest(history, long.length, hash);
  if (!digest) throw new Error('Missing digest');
  expect((await commit(digest)).json()).toMatchObject({ state: { generation: 1, through: 513 } });
  expect((await commit(digest)).statusCode).toBeGreaterThanOrEqual(400);
  expect(t.fake.promptDocument).toHaveBeenCalledTimes(1);
  const raw = new DatabaseSync(join(t.dataDir, 'app.db'));
  try {
    const index = raw
      .prepare('SELECT seq,entry FROM context_window_index WHERE session_id=? ORDER BY seq')
      .all(sessionId);
    expect(index.map((row) => row.seq)).toEqual(long.map((_, i) => i + 1));
    expect(JSON.stringify(index)).not.toContain('私有合成正文');
    expect(JSON.stringify(await scope())).not.toContain('old250');
    raw.prepare('DELETE FROM context_window_index WHERE session_id=? AND seq=257').run(sessionId);
    expect(await scope()).toMatchObject({ reset: true });
    expect((await scope()).summary).toBeUndefined();
  } finally {
    raw.close();
  }
});
it.each(['idle', 'runtime_lost'] as const)(
  'K08 %s 释放未确认的发送记录，迟到的回执不会给下次工具授权',
  async (type) => {
    const data = await recordWindow(t, { sessionId, directory, messageId: 'm4' }, null);
    t.fake.replay([type === 'idle' ? { type, sessionId } : { type }]);
    const late = await t.app.server.inject({
      method: 'POST',
      url: '/internal/context/received',
      headers: headers(),
      payload: { sessionId, requestId: data.snapshot.window.requestId, status: 200 },
    });
    expect(late.json()).toEqual({ accepted: false });
    const raw = new DatabaseSync(join(t.dataDir, 'app.db'), { readOnly: true });
    try {
      expect(
        raw
          .prepare('SELECT received_at AS time FROM context_sends WHERE request_id=?')
          .get(data.snapshot.window.requestId)?.time,
      ).toBeNull();
    } finally {
      raw.close();
    }
  },
);

it('K08 稳定的纯文本摘要续发只核验一次，来源失效时重新查证且不下发全量坐标', async () => {
  vi.spyOn(t.fake, 'promptDocument').mockResolvedValue(result);
  await report();
  await finish();
  await settleSummary(t, id);
  expect((await t.call(compactAssistantOp, { id })).status).toBe(204);
  const finishNext = hold();
  expect((await say()).status).toBe(200);
  const { checkpoint: prior } = await scope();
  expect(prior?.through).toBe(5);
  vi.mocked(t.fake.sessionMessages).mockClear();
  for (let i = 0; i < 6; i++) {
    const message = await scope();
    expect(message.summary?.summaryText).toContain(answer);
    expect(message.summary).not.toHaveProperty('covered');
  }
  expect(t.fake.sessionMessages).not.toHaveBeenCalled();
  history[1] = entry(sessionId, 'm2', 'assistant', '撤销该来源');
  expect((await detail()).summary).toBeNull();
  history.push(entry(sessionId, 'a', 'assistant', '新的回复'));
  expect((await handoffWindow(t, directory, sessionId, history, 6)).json()).toMatchObject({ state: { generation: 2 } });
  expect(JSON.parse(vi.mocked(t.fake.promptDocument).mock.calls.at(-1)?.[0].text ?? '{}')).not.toHaveProperty(
    'previous',
  );
  await finishNext();
});

it('K08 生成时近期更正被编辑，保留原水位，不得用已撤销的材料发布', async () => {
  const part = history[2]?.parts[0];
  if (part?.type !== 'text') throw new Error('Missing user input');
  vi.mocked(t.fake.promptDocument).mockImplementationOnce(async ({ text }) => {
    expect(JSON.parse(text).recent[0].text).toBe(part.text);
    part.text = '撤回，改为只看原件';
    return result;
  });
  const response = await handoffWindow(t, directory, sessionId, history, 2);
  expect(response.statusCode).toBeGreaterThanOrEqual(400);
  expect((await detail()).summary).toBeNull();
  await finish();
});

it('K08 重启后仍核验近期更正，撤销后不得再次交接', async () => {
  expect((await handoffWindow(t, directory, sessionId, history, 2)).statusCode).toBe(200);
  await finish();
  const { dataDir, fake } = t;
  await t.close();
  t = await createTestApp({ dataDir, fake });
  expect((await detail()).summary?.summaryText).toContain(answer);
  history.splice(2, 1);
  expect((await detail()).summary).toBeNull();
  expect((await t.call(compactAssistantOp, { id })).status).toBe(204);
  expect(JSON.parse(vi.mocked(t.fake.promptDocument).mock.calls.at(-1)?.[0].text ?? '{}')).not.toHaveProperty(
    'previous',
  );
});

it.each(['edit', 'withdraw', 'append', 'unread'] as const)(
  'K08 只有管理员实际采用的近期消息影响交接（%s）',
  async (action) => {
    const target = 'violet-report.pdf';
    const corrected = 'Change target to ' + target;
    const text = action === 'unread' ? corrected.repeat(10000) : corrected;
    history = [...history.slice(0, 2), entry(sessionId, 'm3', 'user', text)];
    const calls = vi.mocked(t.fake.promptDocument);
    calls.mockImplementationOnce(async ({ text }) =>
      JSON.stringify({
        handoff: text.includes(target) ? 'The current file is ' + target : 'Keep the initial filename.',
      }),
    );
    expect((await handoffWindow(t, directory, sessionId, history, 2)).statusCode).toBe(200);
    const published = (await detail()).summary?.summaryText;
    expect(published?.includes(target)).toBe(action !== 'unread');
    if (action === 'withdraw') history.splice(2, 1);
    else if (action !== 'append') history[2] = entry(sessionId, 'm3', 'user', 'Keep the original name.');
    history.push(entry(sessionId, 'm4', 'assistant', 'Ready for review.'));
    const valid = action === 'append' || action === 'unread';
    expect((await detail()).summary?.summaryText).toBe(valid ? published : undefined);
    expect((await handoffWindow(t, directory, sessionId, history, history.length)).statusCode).toBe(200);
    const request = JSON.parse(calls.mock.calls[1]?.[0].text ?? '{}');
    expect(request.previous).toBe(valid ? published : undefined);
    expect(request.history[0].messageId).toBe(valid ? 'm3' : 'root');
    if (!valid) expect(JSON.stringify(request)).not.toContain(target);
    await finish();
  },
);
it.each([2, 3, 4])('R-A/B 旧版 v%i 检查点即使校验值有效也须重读原文，连续两次手动压缩只重建一次', async (version) => {
  await finish();
  const compact = () => t.call(compactAssistantOp, { id });
  expect((await compact()).status).toBe(204);
  const db = new DatabaseSync(join(t.dataDir, 'app.db'));
  try {
    const json = db.prepare('SELECT checkpoint FROM context_windows WHERE session_id=?').get(sessionId)?.checkpoint;
    if (typeof json !== 'string') throw new Error('Missing persisted checkpoint');
    const encoded = JSON.stringify({ ...JSON.parse(json), version });
    const checksum = createHash('sha256').update(JSON.stringify(encoded)).digest('hex');
    db.prepare('UPDATE context_windows SET checkpoint=?,checksum=? WHERE session_id=?').run(
      encoded,
      checksum,
      sessionId,
    );
    expect((await compact()).status).toBe(204);
    expect((await detail()).management?.checkpoint).toMatchObject({ generation: 2, through: 5, last: 'latest' });
    expect((await compact()).status).toBe(204);
    expect((await detail()).management?.checkpoint?.generation).toBe(2);
  } finally {
    db.close();
  }
});

it.each(['empty', 'ack', 'refs', 'cut', 'unfinished', 'overflow', 'server', 'timeout', 'secret'] as const)(
  'K07/K09 管理员 %s 只报告一次失败，原水位与原文不变，显式续压再接上成功的交接',
  async (fault) => {
    await finish();
    expect((await t.call(compactAssistantOp, { id })).status).toBe(204);
    const before = await detail();
    history.push(entry(sessionId, 'm6', 'assistant', '下一次要处理的真实反馈。'));
    const original = structuredClone(history);
    const calls = vi.mocked(t.fake.promptDocument);
    calls.mockImplementationOnce(async (input) => {
      if (fault === 'server' || fault === 'overflow')
        throw new Error(fault === 'server' ? 'HTTP 503' : 'HTTP 400 context_length_exceeded');
      if (fault === 'timeout') throw new DOMException('timeout', 'TimeoutError');
      if (fault === 'unfinished') input.onUsage?.({ input: 44, output: 32 }, 0);
      if (fault === 'cut') input.onUsage?.({ input: 44, output: 32 }, 0, 'length');
      if (fault === 'secret') return JSON.stringify({ handoff: 'Bearer secret-synthetic-123456' });
      if (fault === 'refs') return JSON.stringify({ version: 1, items: [{ ref: 'm2p1' }] });
      return fault === 'empty' ? '' : fault === 'ack' ? 'OK' : result;
    });
    expect((await t.call(compactAssistantOp, { id })).status).toBeGreaterThanOrEqual(400);
    expect(calls).toHaveBeenCalledTimes(2);
    const failed = await detail();
    expect(failed.summary).toEqual(before.summary);
    expect(failed.management?.checkpoint).toMatchObject({ generation: 1, through: 5, last: 'latest' });
    expect(['failed', 'rejected']).toContain(failed.management?.events[0]?.status);
    expect(history).toEqual(original);
    expect((await t.call(compactAssistantOp, { id })).status).toBe(204);
    expect((await detail()).management?.checkpoint).toMatchObject({ generation: 2, last: 'm6' });
    expect(calls).toHaveBeenCalledTimes(3);
    expect(JSON.parse(calls.mock.calls[2]?.[0].text ?? '{}')).toMatchObject({
      previous: before.summary?.summaryText,
      history: [{ messageId: 'm6' }],
    });
  },
);

it('管理员按自身容量分段，第二段拒绝后不发布中间交接，旧代和来源仍然可用', async () => {
  await seed();
  const before = await detail();
  const content = '头部。' + '测试 "🌐"\n'.repeat(60000) + '最后的限制。';
  history.push(entry(sessionId, 'm6', 'assistant', content));
  const partial = '这是第一段已经完成的临时交接，未处理到结尾。';
  const worker = vi
    .spyOn(t.fake, 'promptDocument')
    .mockImplementationOnce(async ({ onUsage }) => {
      onUsage?.({ input: 1100, output: 49 }, 0.01, 'stop');
      return JSON.stringify({ handoff: partial });
    })
    .mockImplementationOnce(async ({ onUsage }) => {
      onUsage?.({ input: 900, output: 32, cache: { read: 128, write: 0 } }, 0.02, 'stop');
      throw new Error('provider failure');
    });
  const callsBefore = worker.mock.calls.length;
  expect((await t.call(compactAssistantOp, { id })).status).toBeGreaterThanOrEqual(400);
  const requests = worker.mock.calls.slice(callsBefore).map(([m]) => JSON.parse(m.text));
  expect(requests).toHaveLength(2);
  expect(requests[0].previous).toBe(before.summary?.summaryText);
  expect(requests[1].previous).toBe(partial);
  expect(requests[1].history[0].offset).toBe(requests[0].history[0].text.length);
  const after = await detail();
  expect(after.summary).toEqual(before.summary);
  expect(after.management?.checkpoint).toEqual(before.management?.checkpoint);
  expect(after.management?.events[0]).toMatchObject({
    status: 'failed',
    inputTokens: 2000,
    outputTokens: 81,
    cacheRead: null,
    cacheWrite: null,
    cost: 0.03,
  });
  expect(after.messages.some((row) => row.id === 'm6')).toBe(true);
});
