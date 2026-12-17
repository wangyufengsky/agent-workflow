import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  AutomationAction as A,
  AssistantPage,
  abortAssistantOp,
  changeAssistantAutomationOp,
  changeSessionRequestOp,
  changeSessionWaitOp,
  contactSessionOp,
  createConversationOp,
  ErrorCode,
  grantSessionAccessOp,
  replySessionOp,
  ServerEventType,
  sendAssistantMessageOp,
  sessionRequestOp,
  sessionRequestsOp,
  updateSettingsOp,
  waitForSessionOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { createFakeClock, type FakeClock } from '../../../test/helpers/clock.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

let t: TestApp, clock: FakeClock, a: string, b: string, c: string;
const pause = (id: string, action: A = A.Pause) => t.call(changeAssistantAutomationOp, { id, action, generation: 0 });
const list = async (id = a) => (await t.call(sessionRequestsOp, { id })).body;
const say = (id: string, text: string) =>
  t.call(sendAssistantMessageOp, { id, text, context: { page: AssistantPage.Home, params: {} } });
const wait = (id: string, members: string[], mode: 'any' | 'all' = 'all') =>
  t.call(waitForSessionOp, {
    id,
    clientKey: randomUUID(),
    mode,
    members,
    reason: '等结论',
    resumeInstruction: '汇总',
    delaySeconds: 60,
  });
const detail = async (requestId: string, id = a) => (await t.call(sessionRequestOp, { id, requestId })).body;
const settle = async () => {
  await t.app.services.schedules.settled();
  await t.fake.settled();
  if (t.app.services.assistant.get(a).busy)
    await waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (r) => r.id === a && !r.busy);
};
async function request(id: string, targetId: string) {
  const projectId = t.app.services.assistant.get(targetId).projectId;
  if (!projectId) throw new Error('Missing project');
  const grant = (await t.call(grantSessionAccessOp, { id, targetId, projectId })).body;
  const job = await t.call(contactSessionOp, {
    id,
    grantId: grant.id,
    clientKey: randomUUID(),
    goal: '核对',
    expected: '原值',
  });
  expect(job.status).toBe(201);
  const requestId = job.body.id;
  const message = (await detail(requestId, id)).messages[0];
  if (!message) throw new Error('No question');
  const reply = (text: string, kind: 'clarify' | 'answer' | 'decline' = 'answer') =>
    t.call(replySessionOp, { id: targetId, clientKey: randomUUID(), replyTo: message.id, kind, text });
  return { requestId, reply, message };
}
beforeEach(async () => {
  clock = createFakeClock();
  t = await createTestApp({ clock });
  await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1 });
  const create = async (title: string) =>
    (await t.call(createConversationOp, { title, projectId: (await addProject(t)).project.id })).body.id;
  a = await create('新订单');
  b = await create('旧订单');
  c = await create('公共组件');
  for (const id of [a, b, c]) await pause(id);
});
afterEach(async () => t.close());

it('单槽澄清不消费最终等待，先到答复和中途重启的等待只续接一次', async () => {
  const one = await request(a, b),
    two = await request(a, c);
  const clarification = await one.reply('柜台还是线上', 'clarify');
  await two.reply('公共结论');
  const waiting = await wait(a, [one.requestId, two.requestId]);
  expect(waiting.body).toMatchObject({ status: 'waiting', received: 1 });
  expect(
    (
      await t.call(replySessionOp, {
        id: c,
        kind: 'supplement',
        replyTo: clarification.body.id,
        clientKey: randomUUID(),
        text: '伪造',
      })
    ).status,
  ).toBe(403);
  const supplement = await t.call(replySessionOp, {
    id: a,
    kind: 'supplement',
    replyTo: clarification.body.id,
    clientKey: randomUUID(),
    text: '线上',
  });
  expect(supplement.status).toBe(201);
  expect(t.fake.prompts).toHaveLength(0);
  const { dataDir } = t;
  await t.close();
  t = await createTestApp({ dataDir, clock });
  expect((await list()).wait?.id).toBe(waiting.body.id);
  await pause(a, A.Resume);
  expect(t.app.services.assistant.get(a).busy).toBe(false);
  const answer = {
    id: b,
    replyTo: supplement.body.id,
    kind: 'answer',
    text: '退款结论',
    clientKey: randomUUID(),
  } as const;
  const result = await t.call(replySessionOp, answer);
  expect(result.status).toBe(201);
  expect((await t.call(replySessionOp, answer)).body.id).toBe(result.body.id);
  expect((await t.call(replySessionOp, { ...answer, text: '换答案' })).status).toBe(409);
  expect((await t.call(replySessionOp, { ...answer, clientKey: randomUUID() })).status).toBe(409);
  await settle();
  expect(t.fake.prompts).toHaveLength(1);
  expect(t.fake.prompts[0]?.text).toContain('退款结论');
  expect(t.fake.prompts[0]?.text).toContain('公共结论');
  expect((await list()).lastWait).toMatchObject({ status: 'satisfied', received: 2 });
  expect((await detail(one.requestId, b)).messages.map((m) => m.kind)).toEqual([
    'question',
    'clarify',
    'supplement',
    'answer',
  ]);
});
it.each(['any', 'cancel', 'timeout', 'continue', 'manual'] as const)(
  '只结算一次，未完成项及迟到答案保留在原处（%s）',
  async (action) => {
    const one = await request(a, b),
      two = await request(a, c);
    const saved = await wait(a, [one.requestId, two.requestId], action === 'any' ? 'any' : 'all');
    await pause(a, A.Resume);
    await one.reply('先到结论');
    if (action === 'cancel')
      await t.call(changeSessionRequestOp, {
        id: a,
        requestId: two.requestId,
        action: 'cancel',
        clientKey: randomUUID(),
      });
    if (action === 'continue') await t.call(changeSessionWaitOp, { id: a, waitId: saved.body.id, action: 'continue' });
    if (action === 'manual') await say(a, '新要求');
    if (action === 'timeout') clock.advance(60_000);
    await settle();
    expect(t.fake.prompts).toHaveLength(1);
    expect(JSON.stringify(t.fake.prompts[0])).toContain('先到结论');
    const late = await two.reply('迟到结论');
    expect(late.status).toBe(201);
    expect(late.body.late).toBe(true);
    expect((await detail(two.requestId)).messages.at(-1)).toMatchObject({ late: true, text: '迟到结论' });
    expect((await two.reply('再写一次')).status).toBe(409);
    if (action === 'cancel') expect((await detail(two.requestId)).status).toBe('cancelled');
    expect((await list()).lastWait?.received).toBe(1);
    clock.advance(120_000);
    await settle();
    expect(t.fake.prompts).toHaveLength(1);
    expect(JSON.stringify(t.fake.prompts[0])).not.toContain('迟到结论');
    expect((await list()).lastWait?.status).toBe(
      action === 'cancel'
        ? 'unfulfilled'
        : action === 'timeout'
          ? 'timed_out'
          : action === 'continue' || action === 'manual'
            ? 'continued'
            : 'satisfied',
    );
  },
);
it.each(['any', 'continue', 'deadline'] as const)('结算后同毫秒的回复不改写尚未派发的汇总（%s）', async (mode) => {
  const one = await request(a, b);
  const two = await request(a, c);
  const saved = await wait(a, [one.requestId, two.requestId], mode === 'any' ? 'any' : 'all');
  await one.reply('结算内');
  if (mode === 'continue') await t.call(changeSessionWaitOp, { id: a, waitId: saved.body.id, action: 'continue' });
  if (mode === 'deadline') {
    clock.advance(60_000);
    await settle();
  }
  expect((await list()).lastWait?.received).toBe(1);
  expect((await two.reply('结算外')).body.late).toBe(true);
  const { dataDir } = t;
  await t.close();
  t = await createTestApp({ dataDir, clock });
  await pause(a, A.Resume);
  await settle();
  expect(t.fake.prompts).toHaveLength(1);
  expect(t.fake.prompts[0]?.text).toContain('结算内');
  expect(t.fake.prompts[0]?.text).not.toContain('结算外');
  expect((await list()).lastWait?.received).toBe(1);
});
it('拒绝跨三方的阻塞环，全部失败也只汇总一轮', async () => {
  const one = await request(a, b),
    two = await request(b, c),
    three = await request(c, a);
  expect((await wait(a, [one.requestId], 'any')).status).toBe(201);
  expect((await wait(b, [two.requestId])).status).toBe(201);
  const cycle = await wait(c, [three.requestId]);
  expect(cycle.raw.json()).toMatchObject({ error: { code: ErrorCode.AssistantWaitCycle } });
  expect((await list(c)).wait).toBeNull();
  await one.reply('证据不足', 'decline');
  await pause(a, A.Resume);
  await settle();
  expect((await list()).lastWait).toMatchObject({ status: 'unfulfilled', received: 0, problem: 'no_answer' });
  expect(t.fake.prompts.filter((p) => p.text.includes('证据不足'))).toHaveLength(1);
});
it('相对时长与绝对时刻互斥，只按纠正后的时刻唤醒一次', async () => {
  await pause(a, A.Resume);
  const at = new Date(clock.now() + 30000).toISOString();
  const args = { mode: 'remind_user', at, reason: '开会', resumeInstruction: '提醒我' };
  t.fake.enqueue(
    script()
      .callAppTool('wait_for_sessions', { ...args, delaySeconds: 15 })
      .callAppTool('wait_for_sessions', args)
      .text('已登记'),
  );
  await say(a, '请在 ' + at + ' 提醒我开会');
  await settle();
  expect(t.fake.toolCalls.map((c) => c.isError)).toEqual([true, false]);
  expect((await list()).wait?.deadlineAt).toBe(Date.parse(at));
  clock.advance(15000);
  await settle();
  expect(t.fake.prompts).toHaveLength(1);
  clock.advance(15000);
  await settle();
  expect(t.fake.prompts).toHaveLength(2);
  expect((await list()).wait).toBeNull();
});

it('模型拟定等待后不能再派任务，失败轮次不会激活等待；成功轮次在指定时刻唤醒', async () => {
  await pause(a, A.Resume);
  const args = { mode: 'remind_user', delaySeconds: 10, reason: '检查构建', resumeInstruction: '只分析' };
  t.fake.enqueue(
    script().callAppTool('wait_for_sessions', args).callAppTool('projects_list', {}).error('APIError', 'synthetic'),
  );
  await say(a, '失败等待');
  await settle();
  expect((await list()).lastWait?.status).toBe('cancelled');
  expect(t.fake.toolCalls.at(-1)?.isError).toBe(true);
  clock.advance(20_000);
  await settle();
  expect(t.fake.prompts).toHaveLength(1);
  t.fake.enqueue(script().callAppTool('wait_for_sessions', args).text('已登记'));
  await say(a, '十秒后');
  await settle();
  expect((await list()).wait?.status).toBe('waiting');
  expect(t.app.services.assistant.get(a).busy).toBe(false);
  clock.advance(9999);
  await settle();
  expect(t.fake.prompts).toHaveLength(2);
  clock.advance(1);
  await settle();
  expect(t.fake.prompts).toHaveLength(3);
  expect(t.fake.prompts.at(-1)?.text).toContain('只分析');
});

it('私有唤醒已开始时，主会话原有流式正文的末段仍只落一次', async () => {
  t.fake.enqueue(script().text('主会话'));
  await say(a, '先答复我');
  await settle();
  const sessionId = t.fake.prompts[0]?.sessionId;
  if (!sessionId) throw new Error('Missing conversation');
  const ids = { sessionId, messageId: randomUUID(), partId: randomUUID() };
  const prefix = 'x'.repeat(180);
  t.fake.replay([
    { ...ids, type: 'message', role: 'assistant' },
    { ...ids, type: 'text', kind: 'text', text: '', done: false },
    { ...ids, type: 'text_delta', delta: prefix },
  ]);
  await t.call(waitForSessionOp, {
    id: a,
    clientKey: randomUUID(),
    mode: 'time',
    delaySeconds: 10,
    reason: '提醒',
    resumeInstruction: '发提醒',
  });
  const text = prefix + '完成';
  const end = { ...ids, type: 'text', kind: 'text', text, done: true } as const;
  t.fake.subscribe((e) => {
    if (e.type === 'text' && e.done && e.sessionId !== sessionId) t.fake.replay([end, end]);
  });
  t.fake.enqueue(script().text('独立提醒'));
  await pause(a, A.Resume);
  clock.advance(10000);
  await settle();
  const rows = t.app.services.assistant.transcript(a, 0).entries.filter((e) => e.kind === 'text');
  expect(
    rows
      .filter((e) => e.partId === ids.partId)
      .map((e) => e.data.text)
      .join(''),
  ).toBe(text);
  expect(rows.filter((e) => e.data.text === '独立提醒')).toHaveLength(1);
});

it('用户排队时迟到的跨项目答复取自提交时的真实记录；旧等待不复活', async () => {
  const item = await request(a, b);
  await wait(a, [item.requestId]);
  const held = Promise.withResolvers<{ error: undefined }>();
  const prompts = vi.spyOn(t.fake, 'promptAssistant').mockImplementationOnce(() => ({
    accepted: Promise.resolve(),
    started: Promise.resolve(),
    isRunning: async () => true,
    completed: held.promise,
  }));
  await say(c, '先占用唯一额度');
  t.fake.enqueue(script().text('仍不执行'));
  await say(a, '只看迟到的答复，先不动');
  expect(prompts).toHaveBeenCalledTimes(1);
  const late = await item.reply('实际回传值为 703141。' + '很长的资料'.repeat(380));
  expect(late.body.late).toBe(true);
  const end = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (x) => x.id === a && !x.busy);
  held.resolve({ error: undefined });
  await end;
  const system = prompts.mock.calls.at(-1)?.[0].system;
  expect(system).toContain('703141');
  expect(system).toContain('"late":true');
  expect(system).toContain('"currentWait":null');
  expect(system).toContain('"automationPaused":true');
  expect(system).not.toContain('很长的资料'.repeat(100));
  expect((await list()).wait).toBeNull();
});

const entries = (id: string) => t.app.services.assistant.automationState(id).deliveries;
async function supply(item: Awaited<ReturnType<typeof request>>) {
  const sent = await t.call(replySessionOp, {
    id: a,
    kind: 'supplement',
    replyTo: item.message.id,
    clientKey: randomUUID(),
    text: '也要核对部分退款',
  });
  expect(sent.status).toBe(201);
  return sent.body;
}
async function forever(requestId: string) {
  const res = await t.call(waitForSessionOp, {
    id: a,
    clientKey: randomUUID(),
    mode: 'all',
    members: [requestId],
    reason: '无截止等待',
    resumeInstruction: '汇总可用结论',
  });
  expect(res.body.status).toBe('waiting');
  return res.body.id;
}
it.each(['prepare', 'queue'] as const)('S1 补充合入同一入站后失败只结算一次，冷启不重投（%s）', async (failure) => {
  const item = await request(a, b);
  const first = entries(b)[0];
  const extra = await supply(item);
  const waitId = await forever(item.requestId);
  expect(t.app.services.assistant.automation.list(b)).toMatchObject([
    { id: first?.id, status: 'pending', contentMessageId: extra.id },
  ]);
  const blocked = failure === 'queue';
  if (blocked) {
    t.fake.enqueue(script().hang());
    await pause(c, A.Resume);
    await say(c, '占用唯一额度');
  }
  const prep = vi
    .spyOn(t.fake, 'prepareDelegationModel')
    .mockRejectedValueOnce(new Error('synthetic preparation failure'));
  await pause(b, A.Resume);
  if (blocked) {
    expect(t.app.services.assistant.automationState(b).queued).toBe(true);
    await t.call(abortAssistantOp, { id: b });
    await t.call(abortAssistantOp, { id: c });
  } else if (t.app.services.assistant.get(b).busy)
    await waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (r) => r.id === b && !r.busy);
  await settle();
  expect(prep).toHaveBeenCalledTimes(blocked ? 0 : 1);
  prep.mockRestore();
  const info = await detail(item.requestId);
  expect(info).toMatchObject({ status: 'failed', problem: blocked ? 'interrupted' : ErrorCode.InternalError });
  expect(info.messages.at(-1)?.id).toBe(extra.id);
  expect(entries(b)).toMatchObject([{ id: first?.id, status: blocked ? 'cancelled' : 'failed' }]);
  expect((await list()).wait).toBeNull();
  expect((await list()).lastWait).toMatchObject({
    id: waitId,
    status: 'unfulfilled',
    received: 0,
    problem: 'no_answer',
  });
  expect(t.fake.prompts).toHaveLength(Number(blocked));
  expect(entries(a)).toMatchObject([{ subjectId: waitId, kind: 'resume', status: 'pending' }]);
  expect(
    (await t.call(replySessionOp, { id: b, kind: 'answer', clientKey: randomUUID(), replyTo: extra.id, text: '迟到' }))
      .status,
  ).toBe(409);
  for (let run = 0; run < 2; run++) {
    const { dataDir } = t;
    await t.close();
    t = await createTestApp({ dataDir, clock });
    expect((await list()).wait).toBeNull();
    expect((await detail(item.requestId)).status).toBe('failed');
    expect(entries(a)).toHaveLength(1);
  }
  await pause(a, A.Resume);
  await settle();
  expect(t.fake.prompts.map((p) => JSON.parse(p.text))).toMatchObject([
    { wait: { id: waitId, status: 'unfulfilled' }, results: [{ id: item.requestId, status: 'failed', result: null }] },
  ]);
  expect(entries(a)).toMatchObject([{ kind: 'resume', status: 'completed' }]);
});
it.each(['live', 'cancelled', 'old_generation'] as const)('S1 旧轮中断只允许有效后继接手（%s）', async (state) => {
  const item = await request(a, b);
  await forever(item.requestId);
  t.fake.enqueue(script().hang());
  await pause(b, A.Resume);
  await vi.waitFor(() => expect(t.fake.prompts).toHaveLength(1));
  await pause(b);
  const extra = await supply(item);
  const next = entries(b)[0];
  expect(next).toMatchObject({ status: 'pending', subjectId: item.requestId });
  if (!next) throw new Error('Missing successor');
  if (state !== 'live') {
    const db = new DatabaseSync(join(t.dataDir, 'app.db'));
    try {
      db.prepare(
        state === 'cancelled'
          ? "UPDATE assistant_dispatches SET status='cancelled' WHERE id=?"
          : 'UPDATE assistant_dispatches SET generation=generation+1 WHERE id=?',
      ).run(next.id);
    } finally {
      db.close();
    }
  }
  await t.call(abortAssistantOp, { id: b });
  await settle();
  if (state === 'live') {
    expect((await detail(item.requestId)).status).toBe('pending');
    t.fake.enqueue(
      script().callAppTool('reply_session', { kind: 'answer', replyTo: extra.id, text: '部分退款已核对' }),
    );
    await pause(b, A.Resume);
    await vi.waitFor(async () => expect((await detail(item.requestId)).status).toBe('answered'));
    expect(t.fake.prompts).toHaveLength(2);
    expect(JSON.parse(t.fake.prompts[1]?.text ?? '{}').replyTo).toBe(extra.id);
  } else {
    expect((await detail(item.requestId)).status).toBe('failed');
    expect(t.fake.prompts).toHaveLength(1);
  }
  expect(entries(a)).toMatchObject([{ kind: 'resume', status: 'pending' }]);
  expect((await list()).wait).toBeNull();
});

async function delegateWait() {
  const item = await request(a, b);
  const upstream = await forever(item.requestId);
  t.fake.enqueue(
    script()
      .callAppTool('wait_for_sessions', {
        mode: 'resume',
        delaySeconds: 60,
        reason: '等待材料',
        resumeInstruction: '核对后回复',
      })
      .text('等待检查'),
  );
  await pause(b, A.Resume);
  await vi.waitFor(async () => expect((await list(b)).wait?.status).toBe('waiting'));
  const downstream = (await list(b)).wait;
  if (!downstream) throw new Error('Missing dependent wait');
  expect((await detail(item.requestId)).status).toBe('processing');
  return { item, upstream, downstream };
}
it.each(['cancel', 'message', 'replace'] as const)(
  'S-A 接收方结束等待同步结算上游，重复与冷启不重投（%s）',
  async (action) => {
    const unrelated = await request(a, c);
    const { item, upstream, downstream } = await delegateWait();
    const cancel = () => t.call(changeSessionWaitOp, { id: b, waitId: downstream.id, action: 'cancel' });
    if (action === 'message') {
      t.fake.enqueue(script().text('已切回手动'));
      expect((await say(b, '我自己来。')).status).toBe(200);
      await t.fake.settled();
    } else if (action === 'replace') {
      expect(
        (
          await t.call(waitForSessionOp, {
            id: b,
            mode: 'time',
            delaySeconds: 120,
            reason: '新等待',
            resumeInstruction: '检查其他任务',
            clientKey: randomUUID(),
          })
        ).status,
      ).toBe(201);
      expect((await list(b)).wait?.reason).toBe('新等待');
    } else expect((await cancel()).status).toBe(200);
    expect((await cancel()).status).toBe(409);
    expect(await detail(item.requestId)).toMatchObject({
      status: 'failed',
      queued: true,
      problem: action === 'message' ? 'user_message' : action === 'replace' ? 'replaced' : 'user_cancel',
    });
    expect((await item.reply('迟到的答复')).status).toBe(409);
    expect((await list()).wait).toBeNull();
    expect((await list()).lastWait).toMatchObject({ id: upstream, status: 'unfulfilled', problem: 'no_answer' });
    expect((await detail(unrelated.requestId)).status).toBe('pending');
    expect(entries(a).filter((d) => d.subjectId === upstream)).toMatchObject([{ status: 'pending', kind: 'resume' }]);
    const { dataDir } = t;
    await t.close();
    t = await createTestApp({ dataDir, clock });
    expect((await detail(item.requestId)).status).toBe('failed');
    expect((await list()).wait).toBeNull();
    expect((await detail(unrelated.requestId)).status).toBe('pending');
    expect(entries(a).filter((d) => d.subjectId === upstream)).toHaveLength(1);
    expect(t.fake.prompts).toHaveLength(0);
    t.fake.enqueue(script().text('本次未能取得答复。'));
    await pause(a, A.Resume);
    await vi.waitFor(() =>
      expect(entries(a).filter((d) => d.subjectId === upstream)).toMatchObject([{ status: 'completed' }]),
    );
    expect(await detail(item.requestId)).toMatchObject({ status: 'failed', queued: false });
    expect(t.fake.prompts).toHaveLength(1);
    expect((await detail(unrelated.requestId)).status).toBe('pending');
    clock.advance(61000);
    await settle();
    expect(t.fake.prompts).toHaveLength(1);
  },
);
it('S-A 补充接替原等待后旧取消无权终止新一轮', async () => {
  const { item, downstream } = await delegateWait();
  await pause(b);
  const extra = await supply(item);
  expect((await t.call(changeSessionWaitOp, { id: b, waitId: downstream.id, action: 'cancel' })).status).toBe(409);
  expect((await detail(item.requestId)).status).toBe('pending');
  t.fake.enqueue(script().callAppTool('reply_session', { replyTo: extra.id, kind: 'answer', text: '已核实补充' }));
  await pause(b, A.Resume);
  await vi.waitFor(async () => expect((await detail(item.requestId)).status).toBe('answered'));
  expect((await list()).lastWait?.status).toBe('satisfied');
});

it('S-A 冷启核对旧版取消后未结算的来源，不重排已结算的上游', async () => {
  const { item, upstream, downstream } = await delegateWait();
  const { dataDir } = t;
  await t.close();
  // 模拟修复前的持久态，原等待已取消，来源依然 processing。
  const db = new DatabaseSync(join(dataDir, 'app.db'));
  try {
    expect(
      db
        .prepare(
          "UPDATE assistant_session_waits SET status='cancelled',ended_at=?,problem='user_cancel',settled_ids='[]' WHERE id=?",
        )
        .run(clock.now(), downstream.id).changes,
    ).toBe(1);
  } finally {
    db.close();
  }
  for (const n of [1, 2]) {
    t = await createTestApp({ dataDir, clock });
    expect(await detail(item.requestId)).toMatchObject({ status: 'failed', problem: 'user_cancel' });
    expect((await list()).lastWait).toMatchObject({ id: upstream, status: 'unfulfilled' });
    expect(entries(a).filter((d) => d.subjectId === upstream)).toHaveLength(1);
    if (n === 1) await t.close();
  }
});
