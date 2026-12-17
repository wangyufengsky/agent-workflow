import { randomUUID } from 'node:crypto';
import { copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  changeAssistantAutomationOp,
  changeSessionWaitOp,
  createConversationOp,
  deliverTaskOp,
  PermissionMode,
  sendAssistantMessageOp,
  sessionRequestsOp,
  setConversationPermissionModeOp,
  TaskStatus,
  updateSettingsOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { createFakeClock, type FakeClock } from '../../../test/helpers/clock.ts';
import { addProject, createTask, taskInReview } from '../../../test/helpers/tasks.ts';

let t: TestApp, clock: FakeClock, id: string, projectId: string;
const wait = 'wait_for_sessions',
  check = 'check_session_task';
const args = { mode: 'resume', delaySeconds: 15, reason: '尚未就绪', resumeInstruction: '只核实原任务' };
const request = (ref: string) => '等15秒后再帮我看本项目的任务 ' + ref + ' 是否完成，未完成再等15秒，最多两次。';
const arm = (seconds = 15) =>
  script()
    .callAppTool(wait, { ...args, delaySeconds: seconds })
    .text('已登记');
const remind = (taskId?: string) =>
  script()
    .callAppTool(wait, { ...args, mode: 'remind_user', taskId })
    .text('已登记提醒');
const delegate = (id: string, maxChecks?: number) =>
  script()
    .callAppTool(wait, { ...args, mode: 'check_task', taskId: id, maxChecks })
    .text('已登记检查');
const status = async () => (await t.call(sessionRequestsOp, { id })).body;
async function tick(ms = 0) {
  clock.advance(ms);
  await t.app.services.schedules.settled();
  await t.fake.settled();
}
async function wake(ms = 15000) {
  const expected = t.fake.prompts.length + 1;
  await tick(ms);
  await vi.waitFor(() => expect(t.fake.prompts).toHaveLength(expected));
  await tick();
}
async function start(text: string, model = arm()) {
  t.fake.enqueue(model);
  expect((await t.call(sendAssistantMessageOp, { id, text, context: { page: 'home', params: {} } })).status).toBe(200);
  await tick();
}
beforeEach(async () => {
  clock = createFakeClock();
  t = await createTestApp({ clock });
  await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1 });
  projectId = (await addProject(t)).project.id;
  id = (await t.call(createConversationOp, { projectId })).body.id;
});
afterEach(async () => t.close());

it.each(['before', 'reserved', 'observed'])('R-F 领取中断于 %s，重启后同次观察只续做一次', async (at) => {
  const task = await createTask(t, { projectId, workflow: 'feature', start: false });
  await start(request(task.key), delegate(task.key, 2));
  const { dataDir, fake } = t;
  const file = join(dataDir, 'app.db');
  const backup = join(dataDir, 'checkpoint.db');
  const original = StatementSync.prototype.run;
  const statement =
    at === 'observed' ? 'update "assistant_session_observations"' : 'insert into "assistant_session_observations"';
  let captured = false;
  const run = vi.spyOn(StatementSync.prototype, 'run').mockImplementation(function (this: StatementSync, ...params) {
    if (captured || !this.sourceSQL.startsWith(statement)) return original.apply(this, params);
    captured = true;
    const saved = at === 'before' ? undefined : original.apply(this, params);
    const db = new DatabaseSync(file);
    try {
      db.prepare('VACUUM INTO ?').run(backup);
    } finally {
      db.close();
    }
    return saved ?? original.apply(this, params);
  });
  try {
    fake.enqueue(script().text('已读'));
    await wake();
  } finally {
    run.mockRestore();
  }
  expect(captured).toBe(true);
  const due = clock.now();
  await t.close();
  copyFileSync(backup, file);
  const baseline = fake.prompts.length;
  clock.advance(1000);
  fake.enqueue(script().callAppTool(check, { action: 'check' }).text('核实完成'));
  t = await createTestApp({ dataDir, clock, fake });
  await tick();
  await vi.waitFor(() => expect(fake.prompts).toHaveLength(baseline + 1));
  await tick();
  const expected = { id: task.id, taskStatus: TaskStatus.Draft, checkedAt: at === 'observed' ? due : clock.now() };
  expect(JSON.parse(fake.prompts.at(-1)?.text ?? '{}').wait.task).toMatchObject(expected);
  expect(fake.toolCalls.at(-1)?.isError).toBe(true);
  expect(await status()).toMatchObject({
    wait: null,
    lastWait: { status: 'satisfied', task: { ...expected, used: 1, maxChecks: 2 } },
  });
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    expect(
      db
        .prepare(
          'SELECT d.status, d.problem, o.evidence FROM assistant_dispatches d LEFT JOIN assistant_session_observations o ON o.turn_id=d.turn_id',
        )
        .all(),
    ).toEqual([{ status: 'completed', problem: null, evidence: expect.any(String) }]);
  } finally {
    db.close();
  }
  await tick(60000);
  expect(fake.prompts).toHaveLength(baseline + 1);
});

it.each(['id', 'key'] as const)('R-F 通过 %s 绑定本项目任务，重启后在回复前核实并限制到两次', async (by) => {
  const task = await createTask(t, { projectId, workflow: 'feature', start: false });
  const text = request(task[by]);
  await start(text, delegate(task[by], 2));
  const first = (await status()).wait;
  expect(first).toMatchObject({
    status: 'waiting',
    task: { kind: 'task', id: task.id, used: 0, maxChecks: 2, saveReceipt: false },
  });
  const { dataDir, fake } = t;
  await t.close();
  t = await createTestApp({ dataDir, clock, fake });
  t.fake.enqueue(arm());
  await tick(14999);
  expect(t.fake.prompts).toHaveLength(1);
  await wake(1);
  expect(t.fake.prompts).toHaveLength(2);
  const prompt = JSON.parse(t.fake.prompts.at(-1)?.text ?? '{}');
  expect(prompt).toMatchObject({
    userTask: text,
    nextAction: 'wait',
    repeatDelaySeconds: 15,
    wait: { task: { id: task.id, used: 1, taskStatus: TaskStatus.Draft, state: 'pending' } },
  });
  expect(t.fake.toolCalls.at(-1)?.isError).toBe(false);
  const next = (await status()).wait;
  expect(next).toMatchObject({
    status: 'waiting',
    task: { id: task.id, used: 1, maxChecks: 2, expiresAt: first?.task?.expiresAt },
  });
  expect(next?.id).not.toBe(first?.id);
  t.fake.enqueue(
    script()
      .callAppTool(check, { action: 'check' })
      .callAppTool(check, { action: 'save' })
      .callAppTool(wait, args)
      .text('已到上限'),
  );
  await wake();
  expect(t.fake.prompts).toHaveLength(3);
  const final = JSON.parse(t.fake.prompts.at(-1)?.text ?? '{}');
  expect(final).toMatchObject({
    nextAction: 'report',
    wait: { task: { id: task.id, used: 2, taskStatus: TaskStatus.Draft, state: 'pending' } },
  });
  expect(final).not.toHaveProperty('repeatDelaySeconds');
  expect(t.fake.toolCalls.slice(-3).map((x) => x.isError)).toEqual([true, true, true]);
  expect(final.wait.task).toMatchObject({ id: task.id, taskStatus: TaskStatus.Draft });
  expect(await status()).toMatchObject({ wait: null, lastWait: { task: { used: 2, maxChecks: 2 } } });
  expect(t.app.services.assistant.files(id)).toHaveLength(0);
  await tick(60000);
  expect(t.fake.prompts).toHaveLength(3);
});

it.each(['missing', 'other'] as const)(
  'R-F 任务在本项目中不可见（%s），只允许原范围的有限复查，不泄漏其他项目事实',
  async (mode) => {
    const secret = randomUUID();
    const ref =
      mode === 'missing'
        ? randomUUID()
        : (
            await createTask(t, {
              projectId: (await addProject(t)).project.id,
              workflow: 'feature',
              start: false,
              requirement: secret,
            })
          ).id;
    await start(request(ref), delegate(ref, 2));
    t.fake.enqueue(arm());
    await wake();
    expect(t.fake.prompts).toHaveLength(2);
    expect(t.fake.prompts.at(-1)?.text).toContain(ref);
    expect(t.fake.toolCalls.at(-1)?.isError).toBe(false);
    expect((await status()).wait?.task).toMatchObject({ id: ref, state: 'blocked', problem: 'unavailable', used: 1 });
    t.fake.enqueue(script().callAppTool(check, { action: 'check' }).callAppTool(wait, args).text('无法核实'));
    await wake();
    expect(JSON.parse(t.fake.prompts.at(-1)?.text ?? '{}').wait.task).toMatchObject({
      state: 'blocked',
      problem: 'unavailable',
    });
    expect(t.fake.toolCalls.at(-2)?.isError).toBe(true);
    expect(t.fake.toolCalls.at(-1)?.isError).toBe(true);
    expect((await status()).wait).toBeNull();
    expect(JSON.stringify(t.fake.prompts)).not.toContain(secret);
    expect(JSON.stringify(t.fake.toolCalls)).not.toContain(TaskStatus.Draft);
  },
);

it.each(['stop', 'cancel', 'revoke', 'user', 'expired'] as const)(
  'R-F 普通时间等待在 %s 后不再取得任务状态',
  async (mode) => {
    const task = await createTask(t, { projectId, workflow: 'feature', start: false });
    await start(request(task.id), delegate(task.id, 2));
    const pending = (await status()).wait;
    if (!pending?.task) throw new Error('Missing bound work');
    if (mode === 'cancel') await t.call(changeSessionWaitOp, { id, waitId: pending.id, action: 'cancel' });
    if (mode === 'revoke') await t.call(setConversationPermissionModeOp, { id, permissionMode: PermissionMode.Full });
    if (mode === 'stop') await t.call(changeAssistantAutomationOp, { id, generation: 0, action: 'stop' });
    if (mode === 'user') await start('不用继续了', script().text('已停止'));
    await tick(mode === 'expired' ? pending.task.expiresAt - clock.now() : 60000);
    await tick();
    expect((await status()).wait).toBeNull();
    expect(t.fake.prompts).toHaveLength(mode === 'user' ? 2 : 1);
  },
);
it.each(['once', 'different', 'faster', 'later', 'rebind'] as const)(
  'R-F 不得在恢复时扩大用户给出的次数或间隔（%s）',
  async (mode) => {
    const target = randomUUID();
    await start(
      mode === 'once' ? '15秒后只查一次本项目的任务 ' + target + ' 是否完成' : request(target),
      delegate(target, mode === 'once' ? 1 : 2),
    );
    const attempt =
      mode === 'rebind'
        ? { ...args, mode: 'check_task', taskId: target, maxChecks: 12 }
        : mode === 'different'
          ? { ...args, resumeInstruction: '现在换个任务 ' + randomUUID(), delaySeconds: 150000 }
          : { ...args, delaySeconds: mode === 'faster' ? 1 : mode === 'later' ? 60 : 15 };
    t.fake.enqueue(script().callAppTool(wait, attempt).text('本次结束'));
    await wake();
    expect(t.fake.prompts).toHaveLength(2);
    expect(t.fake.toolCalls.at(-1)?.isError).toBe(true);
    expect((await status()).wait).toBeNull();
  },
);
it.each([
  '15秒后检查本项目的任务是否完成，未完成再等15秒。',
  '等15秒后检查指定网关服务的状态。',
  '15秒后检查本项目的任务 ' + randomUUID() + ' 和任务 ' + randomUUID() + ' 是否完成。',
  '15秒后检查本项目的任务是否完成。\n> 任务 ' + randomUUID(),
])('R-F 无法绑定时登记即说明需要的配置 %s', async (text) => {
  await start(text);
  expect(t.fake.toolCalls[0]?.isError).toBe(true);
  expect(JSON.stringify(t.fake.toolCalls[0]?.result)).toMatch(/target|task ID/i);
  expect((await status()).wait).toBeNull();
});
it.each(['> ', '\x60\x60\x60\n', '~~~\n', 'password =\n', 'X-', ''])(
  'R-F 来源不含该任务或超出检查次数时拒绝登记（%s）',
  async (prefix) => {
    const task = await createTask(t, { projectId, workflow: 'feature', start: false });
    await start('Check in 15 seconds.\n' + prefix + task.key, delegate(task.key, prefix ? 1 : 13));
    expect(t.fake.toolCalls[0]?.isError).toBe(true);
    expect((await status()).wait).toBeNull();
  },
);
it('R-F 提醒不接受代查次数', async () => {
  const task = await createTask(t, { projectId, workflow: 'feature', start: false });
  const input = {
    ...args,
    mode: 'remind_user',
    taskId: task.key,
    maxChecks: 1,
    resumeInstruction: 'Remind the user to check it themselves',
  };
  await start('Remind me to look at ' + task.key + ' myself.', script().callAppTool(wait, input).text('Pending'));
  expect(t.fake.toolCalls[0]?.isError).toBe(true);
  expect((await status()).wait).toBeNull();
});

it('R-F 普通一次性提醒和引用中的任务没有新增权限', async () => {
  await start('15秒后提醒我休息。\n> ' + request(randomUUID()), remind());
  expect((await status()).wait?.task).toBeUndefined();
  t.fake.enqueue(script().callAppTool(check, { action: 'check' }).callAppTool(wait, args).text('到了'));
  await wake();
  expect(t.fake.toolCalls.slice(-2).map((x) => x.isError)).toEqual([true, true]);
  expect((await status()).wait).toBeNull();
});

it('R-F 唤醒时已没有完整的下次等待间隔，仅报告本次结果', async () => {
  const task = await createTask(t, { projectId, workflow: 'feature', start: false });
  await start(request(task.id), delegate(task.id, 2));
  const pending = (await status()).wait;
  if (!pending?.task) throw new Error('Missing bound work');
  t.fake.enqueue(arm());
  await wake(pending.task.expiresAt - clock.now() - 15000);
  const input = JSON.parse(t.fake.prompts.at(-1)?.text ?? '{}');
  expect(input).toMatchObject({ nextAction: 'report', wait: { task: { used: 1, taskStatus: TaskStatus.Draft } } });
  expect(input).not.toHaveProperty('repeatDelaySeconds');
  expect(t.fake.toolCalls.at(-1)?.isError).toBe(true);
  expect((await status()).wait).toBeNull();
});

it('R-F 登记后临时项目任务完成，按新状态停止，不得再等', async () => {
  const task = await taskInReview(t, projectId, { 'sample.ts': 'export const n = 7;\n' });
  await start(request(task.id), delegate(task.id, 2));
  expect((await status()).wait?.task).toMatchObject({ id: task.id, used: 0 });
  const done = await t.call(deliverTaskOp, { id: task.id, strategy: 'squash' });
  expect(done.body.status).toBe(TaskStatus.Completed);
  t.fake.enqueue(script().callAppTool(check, { action: 'check' }).callAppTool(wait, args).text('核对完成'));
  await wake();
  expect(JSON.parse(t.fake.prompts.at(-1)?.text ?? '{}')).toMatchObject({
    nextAction: 'report',
    wait: { task: { used: 1, taskStatus: TaskStatus.Completed } },
  });
  expect(t.fake.toolCalls.at(-2)?.isError).toBe(true);
  expect(JSON.parse(t.fake.prompts.at(-1)?.text ?? '{}').wait.task).toMatchObject({
    id: task.id,
    taskStatus: TaskStatus.Completed,
    state: 'success',
  });
  expect(t.fake.toolCalls.at(-1)?.isError).toBe(true);
  expect(await status()).toMatchObject({ wait: null, lastWait: { task: { used: 1, state: 'success' } } });
});

it('R-F 暂停期间不检查。恢复后只能继续原任务，提议里的其他编号不产生授权', async () => {
  const task = await createTask(t, { projectId, workflow: 'feature', start: false });
  const decoy = randomUUID();
  await start(request(task.id), delegate(task.id, 2));
  const change = (action: 'pause' | 'resume') => t.call(changeAssistantAutomationOp, { id, generation: 0, action });
  expect((await change('pause')).status).toBe(200);
  await tick(15000);
  expect(t.fake.prompts).toHaveLength(1);
  t.fake.enqueue(
    script()
      .callAppTool(wait, { ...args, resumeInstruction: '改查任务 ' + decoy })
      .text('已预约'),
  );
  expect((await change('resume')).status).toBe(200);
  await vi.waitFor(() => expect(t.fake.prompts).toHaveLength(2));
  await tick();
  expect((await status()).wait?.task).toMatchObject({ id: task.id, used: 1, maxChecks: 2 });
  t.fake.enqueue(script().callAppTool(check, { action: 'check' }).text('次数已用完'));
  await wake();
  expect(t.fake.toolCalls.at(-1)?.isError).toBe(true);
  expect(JSON.parse(t.fake.prompts.at(-1)?.text ?? '{}').wait.task).toMatchObject({
    id: task.id,
    taskStatus: TaskStatus.Draft,
  });
  expect((await status()).wait).toBeNull();
});

it('R-F 时间等待不能把任务 ID 用作来信成员，错误说明可直接纠正的字段', async () => {
  const target = randomUUID();
  await start(
    request(target),
    script()
      .callAppTool(wait, { ...args, members: [target] })
      .text('需要修正'),
  );
  expect(t.fake.toolCalls[0]?.isError).toBe(true);
  expect(JSON.stringify(t.fake.toolCalls[0]?.result)).toMatch(/omit members/i);
  expect((await status()).wait).toBeNull();
});

it.each([
  '15秒后提醒我，我自己查看本项目任务 ',
  'I will check it myself. In fifteen seconds just remind me about ',
  '等15秒提醒我自己查看本项目的任务 ',
  '15秒后提醒我去查本项目任务 ',
  '15秒后提醒我，别自动查询任务 ',
  'Remind me in 15 seconds to check task ',
])('R-F 用户自己要查的普通提醒不授予检查工具 %s', async (reminder) => {
  const task = await createTask(t, { projectId, workflow: 'feature', start: false });
  const read = vi.spyOn(t.app.services.tasks, 'statusInProject');
  const list = vi.spyOn(t.app.services.tasks, 'list');
  await start(reminder + task.id, remind(task.id));
  expect(t.fake.toolCalls.map((c) => c.isError)).toEqual([false]);
  const active = (await status()).wait;
  expect(active?.status).toBe('waiting');
  expect(active?.task).toBeUndefined();
  t.fake.enqueue(script().text('到时间了'));
  await wake();
  expect(read).not.toHaveBeenCalled();
  expect(list).not.toHaveBeenCalled();
  const notice = JSON.parse(t.fake.prompts.at(-1)?.text ?? '{}');
  expect(notice.wait.task).toBeUndefined();
  expect(notice.evidence?.recent).toBeUndefined();
  expect(JSON.stringify(notice)).not.toContain(TaskStatus.Draft);
});
it.each(['截止到 15:30', '仅允许检查到今天中午', '最多 13 次', '最多三次，绝对不要自动检查'])(
  'R-F 无法落实的截止、次数或禁止要求不产生跟进授权 %s',
  async (suffix) => {
    await start('等15秒后检查本项目任务 ' + randomUUID() + ' 是否完成，未完成再等15秒，' + suffix);
    expect(t.fake.toolCalls[0]?.isError).toBe(true);
    expect((await status()).wait).toBeNull();
  },
);
it('R-F 日常中文时长与项目任务短编号可直接登记，不把指令中的无关数字算进次数', async () => {
  const task = await createTask(t, { projectId, workflow: 'feature', start: false });
  await start('十五秒后核对 ' + task.key + ' 的状态，未完成再等十五秒，最多检查两次。', delegate(task.key, 2));
  expect((await status()).wait?.task).toMatchObject({ id: task.id, used: 0, maxChecks: 2 });
});

it.each(['只查一次，不要再次等待', '不用再等', 'Check once only. No further waits.'])(
  'R-F 委托读取一次，后继不能增加检查（%s）',
  async (limit) => {
    const task = await createTask(t, { projectId, workflow: 'feature', start: false });
    await start('等15秒后检查本项目任务 ' + task.key + ' 是否完成，' + limit, delegate(task.key));
    expect((await status()).wait?.task).toMatchObject({ id: task.id, maxChecks: 1, used: 0 });
    t.fake.enqueue(arm());
    await wake();
    expect(JSON.parse(t.fake.prompts.at(-1)?.text ?? '{}')).toMatchObject({
      nextAction: 'report',
      wait: { task: { taskStatus: TaskStatus.Draft, used: 1 } },
    });
    expect(t.fake.toolCalls.at(-1)?.isError).toBe(true);
    expect((await status()).wait).toBeNull();
    await tick(15000);
    expect(t.fake.prompts).toHaveLength(2);
  },
);
