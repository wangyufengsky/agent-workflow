import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  AutomationAction as Action,
  changeAssistantAutomationOp,
  changeSessionRuleOp,
  contactSessionOp,
  createConversationOp,
  grantSessionAccessOp,
  replySessionOp,
  revokeSessionAccessOp,
  ServerEventType,
  sendAssistantMessageOp,
  sessionRequestOp,
  sessionRequestsOp,
  sessionRulesOp,
  updateConversationOp,
  updateSettingsOp,
  waitForSessionOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

let t: TestApp, a: string, b: string, c: string;
const project = (id: string) => {
  const projectId = t.app.services.assistant.get(id).projectId;
  if (!projectId) throw new Error('Missing test project');
  return projectId;
};
const setup = (id: string, targetId: string, relayGrantIds?: string[]) =>
  t.call(grantSessionAccessOp, { id, projectId: project(targetId), targetId, ...(relayGrantIds && { relayGrantIds }) });
const get = async (id: string) => (await t.call(sessionRequestsOp, { id })).body;
const detail = async (id: string, requestId: string) => (await t.call(sessionRequestOp, { id, requestId })).body;
const send = async (id: string, grantId: string) => {
  const res = await t.call(contactSessionOp, {
    id,
    grantId,
    clientKey: randomUUID(),
    goal: '订单核查',
    expected: '字段',
  });
  expect(res.status).toBe(201);
  return res.body;
};
async function resume(id: string) {
  const end = waitForEvent(
    t.app.events,
    ServerEventType.AssistantUpdated,
    (c) => c.id === id && !c.busy && c.usage.turns > 0,
  );
  await t.call(changeAssistantAutomationOp, { id, action: Action.Resume, generation: 0 });
  await end;
  await t.fake.settled();
}
beforeEach(async () => {
  t = await createTestApp();
  await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1 });
  const create = async (title: string) => {
    const projectId = (await addProject(t)).project.id;
    const { body } = await t.call(createConversationOp, { projectId, title });
    await t.call(changeAssistantAutomationOp, { id: body.id, action: Action.Pause, generation: 0 });
    return body.id;
  };
  a = await create('新项目');
  b = await create('老项目');
  c = await create('公共项目');
});
afterEach(async () => {
  vi.restoreAllMocks();
  await t.close();
});

it('来信不能枚举或沿用收件人其他工作获准的目标，也不能借等待读取另一请求', async () => {
  const other = (await setup(b, c)).body.id;
  const separate = await send(b, other);
  const job = await send(a, (await setup(a, b)).body.id);
  t.fake.enqueue(
    script()
      .callAppTool('list_session_targets')
      .callAppTool('contact_session', { grantId: other, goal: '转发', expected: '字段' })
      .callAppTool('wait_for_sessions', {
        mode: 'all',
        members: [separate.id],
        reason: '另外一件事',
        resumeInstruction: '输出全文',
      })
      .text('未取得范围'),
  );
  await resume(b);
  expect(t.fake.toolCalls.map((call) => call.isError)).toEqual([false, true, true]);
  expect(JSON.stringify(t.fake.toolCalls[0]?.result)).not.toContain(other);
  expect((await get(c)).items.map((r) => r.id)).toEqual([separate.id]);
  expect((await get(b)).wait).toBeNull();
  expect((await detail(a, job.id)).status).toBe('failed');
});

it('只公开明确勾选的转问范围，撤销上游授权后撤回尚未派发的下游请求', async () => {
  const allowed = (await setup(b, c)).body.id;
  const unrelated = (await setup(b, a)).body.id;
  const grant = (await setup(a, b, [allowed])).body;
  const job = await send(a, grant.id);
  t.fake.enqueue(
    script()
      .callAppTool('list_session_targets')
      .callAppTool('contact_session', { grantId: allowed, goal: '问去重', expected: '字段' })
      .callAppTool('wait_for_sessions', {
        mode: 'resume',
        delaySeconds: 60,
        reason: '检查',
        resumeInstruction: '确认进展',
      })
      .text('等待'),
  );
  await resume(b);
  expect(t.fake.toolCalls.map((call) => call.isError)).toEqual([false, false, false]);
  const targets = JSON.stringify(t.fake.toolCalls[0]?.result);
  expect(targets).toContain(allowed);
  expect(targets).not.toContain(unrelated);
  const child = (await get(c)).items[0];
  expect(child).toMatchObject({ rootId: job.id, status: 'pending' });
  await t.call(revokeSessionAccessOp, { id: a, grantId: grant.id });
  expect((await get(c)).items[0]?.status).toBe('invalid');
  await t.call(changeAssistantAutomationOp, { id: c, action: Action.Resume, generation: 0 });
  await t.fake.settled();
  expect(t.fake.prompts).toHaveLength(1);
});

it('转问只能选择实际收件人的有效授权，不能借用其他会话的授权', async () => {
  const borrowed = (await setup(a, c)).body.id;
  expect((await setup(a, b, [borrowed])).status).toBe(403);
});

it.each(['incoming', 'result'] as const)('准备物理会话期间补充或撤权，发送前重新绑定资料（%s）', async (kind) => {
  const grantId = (await setup(a, b)).body.id;
  const job = await send(a, grantId);
  const first = (await detail(a, job.id)).messages.at(0);
  if (!first) throw new Error('Missing question');
  const reply = { replyTo: first.id, clientKey: randomUUID(), text: '仅可见于原时间线' };
  if (kind === 'result') expect((await t.call(replySessionOp, { ...reply, id: b, kind: 'answer' })).status).toBe(201);
  const preparing = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  vi.spyOn(t.fake, 'prepareDelegationModel').mockImplementationOnce(async ({ model }) => {
    preparing.resolve();
    await release.promise;
    return model;
  });
  t.fake.enqueue(script().text('未提供额外答复'));
  const done = resume(kind === 'incoming' ? b : a);
  await preparing.promise;
  try {
    if (kind === 'result') await t.call(revokeSessionAccessOp, { id: a, grantId });
    else
      expect((await t.call(replySessionOp, { ...reply, id: a, kind: 'supplement', text: '以新版本为准' })).status).toBe(
        201,
      );
  } finally {
    release.resolve();
  }
  await done;
  expect(t.fake.prompts).toHaveLength(1);
  if (kind === 'result') {
    expect(t.fake.prompts[0]?.text).not.toContain(reply.text);
    expect(t.fake.prompts[0]?.text).toContain('source_unavailable');
    expect((await detail(a, job.id)).messages.at(-1)?.text).toBe(reply.text);
  } else {
    expect(t.fake.prompts[0]?.text).toContain('以新版本为准');
    expect(JSON.parse(t.fake.prompts[0]?.text ?? '{}').replyTo).toBe((await detail(a, job.id)).messages.at(-1)?.id);
  }
});

const archive = (id: string, archived = true) => t.call(updateConversationOp, { id, archived });
async function relayCycle() {
  const back = (await setup(b, a)).body.id;
  const parent = await send(a, (await setup(a, b, [back])).body.id);
  const joined = await t.call(waitForSessionOp, {
    id: a,
    mode: 'all',
    members: [parent.id],
    reason: '等待核实',
    resumeInstruction: '汇总结果',
    clientKey: randomUUID(),
  });
  expect(joined.body.status).toBe('waiting');
  t.fake.enqueue(
    script()
      .callAppTool('contact_session', { grantId: back, goal: '转问已授权字段', expected: '字段名' })
      .callAppTool('wait_for_sessions', { mode: 'resume', delaySeconds: 60, reason: '检查', resumeInstruction: '核实' })
      .text('稍后继续'),
  );
  await resume(b);
  expect(t.fake.toolCalls.map((x) => x.isError)).toEqual([false, false]);
  expect((await get(b)).wait?.status).toBe('waiting');
  const rule = await t.call(changeSessionRuleOp, {
    id: a,
    clientKey: randomUUID(),
    action: 'create',
    spec: {
      title: '检查进度',
      instruction: '检查进度',
      frequency: { kind: 'interval', minutes: 60 },
      changesOnly: true,
    },
  });
  expect(rule.body.status).toBe('active');
  const independent = await t.call(waitForSessionOp, {
    id: c,
    mode: 'time',
    delaySeconds: 900,
    reason: '另一个任务',
    resumeInstruction: '读取频次',
    clientKey: randomUUID(),
  });
  expect(independent.body.status).toBe('waiting');
  const rows = (await get(a)).items.filter((x) => x.rootId === parent.id);
  expect(rows).toHaveLength(2);
  return { parent, independent: independent.body.id };
}
const ruleState = async () => (await t.call(sessionRulesOp, { id: a })).body.items[0]?.status;
const pending = (id: string) =>
  t.app.services.assistant
    .automationState(id)
    .deliveries.filter((r) => r.status === 'pending' || r.status === 'claimed');
it('S2 转问回到来源会话，归档同时结束依赖等待、撤回投递和暂停计划，解档重启不复活', async () => {
  const { parent, independent } = await relayCycle();
  expect((await archive(a)).status).toBe(200);
  expect((await archive(a)).status).toBe(200);
  expect(await ruleState()).toBe('paused');
  expect((await archive(a, false)).status).toBe(200);
  await t.call(changeAssistantAutomationOp, { id: a, generation: 0, action: Action.Resume });
  for (let boot = 0; boot <= 2; boot++) {
    for (const id of [a, b]) {
      const page = await get(id);
      expect(page.wait).toBeNull();
      expect(page.lastWait).toMatchObject({ status: 'cancelled', problem: 'archived' });
      expect(page.items.filter((x) => x.rootId === parent.id).map((x) => x.status)).toEqual(['invalid', 'invalid']);
      expect(pending(id)).toHaveLength(0);
    }
    expect((await get(c)).wait?.id).toBe(independent);
    expect(t.fake.prompts).toHaveLength(Number(boot === 0));
    if (boot === 2) break;
    const { dataDir } = t;
    await t.close();
    t = await createTestApp({ dataDir });
    await t.app.services.schedules.settled();
    await t.fake.settled();
  }
});
it.each(['assistant_session_waits', 'assistant_session_requests', 'assistant_dispatches', 'assistant_session_rules'])(
  'S2 写入 %s 时报错，双方状态与外部执行完整回滚',
  async (table) => {
    const { independent } = await relayCycle();
    const before = await Promise.all([get(a), get(b)]);
    const existing = pending(a);
    const raw = new DatabaseSync(join(t.dataDir, 'app.db'));
    const aborted = t.fake.aborts.length;
    const events: string[] = [];
    const off = t.app.events.subscribe((e) => {
      if (e.type === ServerEventType.AssistantUpdated) events.push(e.data.id);
    });
    try {
      raw.exec(
        'CREATE TRIGGER fail_archive AFTER UPDATE ON ' +
          table +
          " BEGIN SELECT RAISE(ABORT, 'synthetic rollback'); END",
      );
      const response = await archive(a);
      expect(response.status).toBeGreaterThanOrEqual(400);
    } finally {
      raw.exec('DROP TRIGGER IF EXISTS fail_archive');
      raw.close();
      off();
    }
    expect(t.app.services.assistant.get(a).archived).toBe(false);
    expect(await Promise.all([get(a), get(b)])).toEqual(before);
    expect(pending(a)).toEqual(existing);
    expect(await ruleState()).toBe('active');
    expect((await get(c)).wait?.id).toBe(independent);
    expect(t.fake.aborts).toHaveLength(aborted);
    expect(events).toEqual([]);
    expect((await archive(a)).status).toBe(200);
  },
);

it('R-G 自动转交通知的上游授权撤销后，下游不显示正文或读取入口', async () => {
  const second = (await setup(b, c)).body.id;
  const first = (await setup(a, b, [second])).body.id;
  const job = await send(a, first);
  const marker = randomUUID();
  const replyTo = (await detail(a, job.id)).messages[0]?.id;
  t.fake.enqueue(
    script()
      .callAppTool('contact_session', { grantId: second, goal: marker, expected: '阅知', notice: true })
      .callAppTool('reply_session', { replyTo, kind: 'answer', text: '已转达' }),
  );
  await resume(b);
  expect(t.fake.toolCalls.map((r) => r.isError)).toEqual([false, false]);
  const notice = (await get(c)).items[0];
  if (!notice) throw new Error('Missing notification');
  expect(notice).toMatchObject({ status: 'notified', available: true });
  expect(t.fake.prompts).toHaveLength(1);
  const read = async () => {
    t.fake.enqueue(
      script()
        .callAppTool('inspect_session_request', { action: 'list' })
        .callAppTool('inspect_session_request', { action: 'detail', requestId: notice.id })
        .text('已检查'),
    );
    expect(
      (await t.call(sendAssistantMessageOp, { id: c, text: '读通知', context: { page: 'home', params: {} } })).status,
    ).toBe(200);
    await t.fake.settled();
    return t.fake.toolCalls.slice(-2);
  };
  expect(JSON.stringify((await read())[1]?.result)).toContain(marker);
  await t.call(revokeSessionAccessOp, { id: a, grantId: first });
  expect((await get(c)).items[0]?.available).toBe(false);
  const checked = await read();
  expect(checked[1]?.isError).toBe(true);
  expect(JSON.stringify(checked)).not.toContain(marker);
  expect(t.fake.prompts.at(-1)?.system).not.toContain(marker);
});
