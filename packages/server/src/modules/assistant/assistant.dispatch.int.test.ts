import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  AutomationAction as Action,
  AppError,
  AssistantPage,
  abortAssistantOp,
  assistantAutomationOp,
  beginSessionContactOp,
  changeAssistantAutomationOp,
  createConversationOp,
  ErrorCode,
  DispatchStatus as S,
  ServerEventType,
  sendAssistantMessageOp,
  sessionRequestOp,
  updateSettingsOp,
} from '@aw/shared';
import type { Messages } from '@aw/shared/context';
import { afterEach, expect, it, vi } from 'vitest';
import { createFakeOpencode, script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

let t: TestApp;
afterEach(async () => {
  vi.restoreAllMocks();
  await t.close();
});
const owner = async () => (await t.call(createConversationOp, {})).body.id;
const ask = (id: string, text: string) =>
  t.call(sendAssistantMessageOp, { id, text, context: { page: AssistantPage.Home, params: {} } });
async function idle(id: string) {
  if (t.app.services.assistant.get(id).busy)
    await waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
}
async function restart() {
  const { dataDir, fake } = t;
  await t.close();
  t = await createTestApp({ dataDir, fake });
}

it('停在提交后或领取后可恢复，已收与未知不盲发，重启两次不扫描历史 outbox', async () => {
  t = await createTestApp();
  const ids = await Promise.all(Array.from({ length: 7 }, owner));
  const [pending, claimed, received, unknown, accepted, completed, legacy] = ids;
  if (!pending || !claimed || !received || !unknown || !accepted || !completed || !legacy)
    throw new Error('Missing owner');
  for (const id of ids.slice(0, -1)) t.app.services.assistant.queueMessage(id, 'payload-' + id);
  const dataDir = t.dataDir;
  await t.close();
  const raw = new DatabaseSync(join(dataDir, 'app.db'));
  raw
    .prepare('insert into assistant_outbox(conversation_id,text,created_at) values (?,?,?)')
    .run(legacy, 'pre-migration', 1);
  const update = raw.prepare(
    'update assistant_dispatches set status=?, message_id=?, session_id=?, turn_id=? where conversation_id=?',
  );
  for (const id of [claimed, received, unknown, accepted, completed]) {
    update.run(
      id === claimed ? S.Claimed : id === accepted ? S.Accepted : S.Sending,
      'msg_' + id,
      'ses_' + id,
      100 + ids.indexOf(id),
      id,
    );
  }
  raw.prepare('delete from assistant_outbox where conversation_id=?').run(accepted);
  raw.close();
  const fake = createFakeOpencode();
  vi.spyOn(fake, 'sessionMessages').mockImplementation(async ({ sessionId }) => {
    const id = sessionId.slice(4);
    const input = {
      id: 'msg_' + id,
      role: 'user',
      sessionID: id === unknown ? 'ses_other' : sessionId,
      time: { created: 1 },
      agent: 'probe',
      model: { providerID: 'p', modelID: 'm' },
    } as const;
    const history: Messages = [{ info: input, parts: [] }];
    if (id === completed)
      history.push({
        info: {
          role: 'assistant',
          sessionID: sessionId,
          parentID: input.id,
          id: 'reply',
          time: { created: 2, completed: 3 },
          mode: 'agent',
          modelID: 'm',
          providerID: 'p',
          agent: 'probe',
          path: { root: '/', cwd: '/' },
          cost: 0,
          tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
          finish: 'stop',
        },
        parts: [],
      });
    return history;
  });
  t = await createTestApp({ dataDir, fake });
  await Promise.all(ids.map(idle));
  await restart();
  await Promise.all(ids.map(idle));
  const queue = t.app.services.assistant.automation;
  expect(ids.map((id) => queue.list(id)[0]?.status)).toEqual([
    S.Completed,
    S.Completed,
    S.Interrupted,
    S.Uncertain,
    S.Interrupted,
    S.Completed,
    undefined,
  ]);
  expect(fake.prompts.map((p) => p.text).sort()).toEqual([pending, claimed].map((id) => 'payload-' + id).sort());
  expect(queue.messages(unknown, 'app')).toEqual([]);
  expect(queue.messages(unknown, 'user')).toEqual([]);
  expect(queue.messages(legacy, 'user')).toMatchObject([{ text: 'pre-migration' }]);
  await ask(unknown, '人工检查');
  await idle(unknown);
  expect(fake.prompts.at(-1)?.text).toBe('人工检查');
  expect(queue.list(unknown)[0]?.status).toBe(S.Uncertain);
  const receipt = (await t.call(assistantAutomationOp, { id: unknown })).body;
  const action = { id: unknown, deliveryId: receipt.deliveries[0]?.id, generation: receipt.generation };
  expect((await t.call(changeAssistantAutomationOp, { ...action, action: Action.Verify })).body.uncertain).toBe(true);
  expect(
    (await t.call(changeAssistantAutomationOp, { ...action, id: pending, action: Action.Acknowledge })).status,
  ).toBe(409);
  expect((await t.call(changeAssistantAutomationOp, { ...action, action: Action.Acknowledge })).body.uncertain).toBe(
    false,
  );
  expect(queue.messages(unknown, 'app')).toEqual([]);
  expect(queue.messages(unknown, 'user')).toEqual([]);
  expect(fake.prompts.at(-1)?.text).toBe('人工检查');
});

it('只确认已提交的一批，执行中新增事件在首轮释放名额后单独派发', async () => {
  t = await createTestApp();
  await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1 });
  const id = await owner();
  const service = t.app.services.assistant;
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const create = t.fake.createSession.bind(t.fake);
  vi.spyOn(t.fake, 'createSession').mockImplementationOnce(async (input) => {
    entered.resolve();
    await resume.promise;
    return create(input);
  });
  service.queueMessage(id, '第一批');
  const sent = service.flush(id);
  await entered.promise;
  service.queueMessage(id, '仍未发送');
  resume.resolve();
  await sent;
  await idle(id);
  expect(t.fake.prompts[0]?.text).toBe('第一批\n\n仍未发送');
  t.fake.enqueue(script().text('已核对'));
  const prompt = t.fake.promptAssistant.bind(t.fake);
  vi.spyOn(t.fake, 'promptAssistant').mockImplementationOnce((input) => {
    const request = prompt(input);
    service.queueMessage(id, '跨发送边界到达');
    return request;
  });
  service.queueMessage(id, '当前批');
  await service.flush(id);
  await t.fake.settled();
  await idle(id);
  expect(t.fake.prompts.map((p) => p.text)).toEqual(['第一批\n\n仍未发送', '当前批', '跨发送边界到达']);
  expect(service.automation.list(id).map((r) => r.status)).toEqual(Array(4).fill(S.Completed));
});

it('排队时暂停不消耗消息或槽位，人工插话不带暂停资料，明确停止作废旧代', async () => {
  t = await createTestApp();
  await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1 });
  const id = await owner();
  const other = await owner();
  t.fake.enqueue(script().hang());
  await ask(other, '占用');
  const service = t.app.services.assistant;
  const change = (action: Action, generation = 0) => t.call(changeAssistantAutomationOp, { id, generation, action });
  service.queueMessage(id, '暂停资料');
  await service.flush(id);
  expect(service.get(id).queuePosition).toBe(1);
  expect((await change(Action.Pause)).body.paused).toBe(true);
  expect(service.get(id).busy).toBe(false);
  expect((await ask(id, '人工插话')).status).toBe(200);
  await t.call(abortAssistantOp, { id: other });
  await idle(id);
  expect(t.fake.prompts.at(-1)?.text).toBe('人工插话');
  await change(Action.Resume);
  await idle(id);
  expect(t.fake.prompts.at(-1)?.text).toBe('暂停资料');
  await change(Action.Pause);
  service.queueMessage(id, '旧代');
  expect((await change(Action.Stop)).body.generation).toBe(1);
  expect((await change(Action.Resume)).status).toBe(409);
  expect((await change(Action.Resume, 1)).status).toBe(200);
  await restart();
  expect(t.fake.prompts.map((p) => p.text)).toEqual(['占用', '人工插话', '暂停资料']);
  expect(t.app.services.assistant.automation.list(id).map((r) => r.status)).toEqual([S.Cancelled, S.Completed]);
});

it('超过最近五十条记录时仍能逐项处理更早的所有待核实投递', async () => {
  t = await createTestApp();
  const id = await owner();
  const { dataDir, fake } = t;
  await t.close();
  const db = new DatabaseSync(join(dataDir, 'app.db'));
  const add = db.prepare(
    "insert into assistant_dispatches(conversation_id, event_key, kind, subject_id, generation, status, created_at, updated_at) values (?, ?, 'outbox', ?, 0, ?, 1, 1)",
  );
  for (let i = 1; i <= 60; i++) add.run(id, 'record:' + i, String(i), i <= 2 ? S.Uncertain : S.Completed);
  db.close();
  t = await createTestApp({ dataDir, fake });
  const initial = (await t.call(assistantAutomationOp, { id })).body;
  expect(initial.uncertain).toBe(true);
  expect(initial.deliveries.slice(0, 3).map((row) => row.subjectId)).toEqual(['2', '1', '60']);
  expect(initial.deliveries).toHaveLength(52);
  for (const [i, row] of initial.deliveries.slice(0, 2).entries()) {
    const result = await t.call(changeAssistantAutomationOp, {
      id,
      deliveryId: row.id,
      generation: initial.generation,
      action: Action.Acknowledge,
    });
    expect(result.body.uncertain).toBe(i === 0);
  }
  expect(fake.prompts).toHaveLength(0);
});

function failAfterSubmit() {
  vi.spyOn(t.fake, 'promptAssistant').mockImplementationOnce(() => {
    const failure = new AppError(ErrorCode.OpencodeRequestFailed, 'HTTP 500', {
      responseReceived: true,
      deliveryUncertain: true,
    });
    return {
      accepted: Promise.reject(failure),
      started: Promise.withResolvers<void>().promise,
      isRunning: async () => false,
      completed: Promise.reject(failure),
    };
  });
}

it('HTTP 返回错误但不能证明未提交时，后续人工消息不夹带旧回送', async () => {
  t = await createTestApp();
  const id = await owner();
  const service = t.app.services.assistant;
  failAfterSubmit();
  service.queueMessage(id, '已经入站的回送');
  await expect(service.flush(id)).rejects.toMatchObject({ code: ErrorCode.OpencodeRequestFailed });
  await idle(id);
  await restart();
  await ask(id, '仅此消息');
  await idle(id);
  expect(t.fake.prompts.map((p) => p.text)).toEqual(['仅此消息']);
  expect((await t.call(assistantAutomationOp, { id })).body.uncertain).toBe(true);
});

it('两端的往来能定位待核实投递，结束后不再显示正在执行', async () => {
  t = await createTestApp();
  const source = await owner();
  const { project } = await addProject(t);
  failAfterSubmit();
  const first = await t.call(beginSessionContactOp, {
    id: source,
    clientKey: 'direct',
    goal: '核对原文',
    expected: '证据',
    projectId: project.id,
  });
  expect(first.status).toBe(201);
  const { id: requestId, targetId } = first.body;
  await idle(targetId);
  const read = async (id: string) => (await t.call(sessionRequestOp, { id, requestId })).body;
  const receipt = (await t.call(assistantAutomationOp, { id: targetId })).body;
  expect(receipt.uncertain).toBe(true);
  for (const id of [source, targetId]) {
    expect(await read(id)).toMatchObject({ uncertainConversationId: targetId, queued: false });
  }
  const closed = await t.call(changeAssistantAutomationOp, {
    id: targetId,
    deliveryId: receipt.deliveries[0]?.id,
    generation: receipt.generation,
    action: Action.Acknowledge,
  });
  expect(closed.body.uncertain).toBe(false);
  await idle(source);
  expect(await read(source)).toMatchObject({
    uncertainConversationId: null,
    status: 'failed',
    problem: 'closed_by_user',
  });
  // 来源收到失败结果，原问题不再次投给目标。
  expect(t.app.services.assistant.automation.list(targetId)).toMatchObject([
    { kind: 'incoming', status: S.Interrupted },
  ]);
  expect(t.app.services.assistant.automation.list(source)).toMatchObject([{ kind: 'result', status: S.Completed }]);
  expect(t.fake.prompts).toHaveLength(1);
  expect(JSON.parse(t.fake.prompts[0]?.text ?? '{}')).toMatchObject({
    id: requestId,
    status: 'failed',
    problem: 'closed_by_user',
    result: null,
  });
});
