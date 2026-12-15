import { randomUUID } from 'node:crypto';
import {
  AutomationAction as A,
  AssistantPage,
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
      action === 'timeout' ? 'timed_out' : action === 'continue' || action === 'manual' ? 'continued' : 'satisfied',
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
  expect((await list()).lastWait).toMatchObject({ status: 'satisfied', received: 0 });
  expect(t.fake.prompts.filter((p) => p.text.includes('证据不足'))).toHaveLength(1);
});
it('模型拟定等待后不能再派任务，失败轮次不会激活等待；成功轮次在指定时刻唤醒', async () => {
  await pause(a, A.Resume);
  const args = { mode: 'time', delaySeconds: 10, reason: '检查构建', resumeInstruction: '只分析' };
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
