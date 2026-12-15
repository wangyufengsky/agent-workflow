import { randomUUID } from 'node:crypto';
import {
  AssistantPage,
  changeAssistantAutomationOp,
  changeSessionRuleOp,
  confirmAssistantCallOp,
  createConversationOp,
  createScheduleOp,
  deleteConversationOp,
  getScheduleOp,
  listConfirmationsOp,
  PermissionMode,
  type ReportDisposition,
  type RuleAction,
  type RuleSpec,
  SCHEDULE_CHECK_INTERVAL_MS,
  ServerEventType,
  sendAssistantMessageOp,
  sessionRuleRunsOp,
  sessionRulesOp,
  setConversationPermissionModeOp,
  updateConversationOp,
  updateSettingsOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { createFakeClock, type FakeClock } from '../../../test/helpers/clock.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject, taskReaches } from '../../../test/helpers/tasks.ts';
import { OpencodeEventType } from '../opencode/index.ts';

const minute = 60_000,
  hour = 60 * minute;
const start = Date.parse('2026-02-02T09:00:00Z');
let t: TestApp, id: string, clock: FakeClock;
const spec: RuleSpec = {
  title: '构建检查',
  instruction: '检查构建，只汇报变化',
  frequency: { kind: 'interval', minutes: 60 },
  changesOnly: true,
  stopWhen: '构建恢复',
};
const create = (input: RuleSpec = spec, clientKey = randomUUID()) =>
  t.call(changeSessionRuleOp, { id, clientKey, action: 'create', spec: input });
const act = (
  ruleId: string,
  revision: number,
  action: RuleAction,
  update?: RuleSpec,
  clientKey: string = randomUUID(),
) => t.call(changeSessionRuleOp, { id, ruleId, revision, action, spec: update, clientKey });
const list = async () => (await t.call(sessionRulesOp, { id })).body.items;
const runs = async (ruleId: string) => (await t.call(sessionRuleRunsOp, { id, ruleId })).body.items;
async function advance(ms: number) {
  let left = ms;
  do {
    clock.advance(Math.min(SCHEDULE_CHECK_INTERVAL_MS, left));
    await t.app.services.schedules.settled();
    left -= SCHEDULE_CHECK_INTERVAL_MS;
  } while (left > 0);
}
function holding() {
  const gate = Promise.withResolvers<void>();
  const off = t.fake.subscribe((e) => {
    if (e.type === OpencodeEventType.Retry) {
      off();
      gate.resolve();
    }
  });
  return gate.promise;
}
async function idle() {
  if (t.app.services.assistant.get(id).busy)
    await waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
}
async function restart(ms: number) {
  const { dataDir } = t;
  await t.close();
  clock = createFakeClock(clock.now() + ms);
  t = await createTestApp({ dataDir, clock });
}
function report(disposition: ReportDisposition, text: string, options: { forge?: boolean; hold?: boolean } = {}) {
  const prompt = t.fake.promptAssistant.bind(t.fake);
  vi.spyOn(t.fake, 'promptAssistant').mockImplementationOnce((input) => {
    const { runId, revision } = JSON.parse(input.text);
    const model = script().callAppTool('report_schedule_result', {
      runId: options.forge ? 'not-this-run' : runId,
      revision,
      disposition,
      summary: text,
      evidence: '构建报告 #56',
    });
    if (options.hold) model.retry('等待测试屏障');
    t.fake.enqueue(model.text('检查的草稿不应进入会话').usage(100, 20, 0.017));
    return prompt(input);
  });
}
beforeEach(async () => {
  clock = createFakeClock(start);
  t = await createTestApp({ clock });
  await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1 });
  id = (await t.call(createConversationOp, { title: '监测' })).body.id;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await t.close();
});

it('09:00 起每小时，12:35 重启两次仅补 12:00，错过两次；截止本身不可启动', async () => {
  const key = randomUUID();
  const first = await create(spec, key);
  expect(first.status).toBe(200);
  const rule = first.body;
  expect((await create(spec, key)).body.id).toBe(rule.id);
  expect((await create({ ...spec, title: '另一个' }, key)).status).toBe(409);
  const expired = (await create({ ...spec, endAt: start + 3 * hour })).body;
  await restart(3 * hour + 35 * minute);
  report('unchanged', '没有变化');
  await advance(0);
  await idle();
  expect(await runs(rule.id)).toMatchObject([
    { status: 'unchanged', dueAt: start + 3 * hour, missed: 2, startedAt: start + 3 * hour + 35 * minute },
  ]);
  expect(await runs(expired.id)).toMatchObject([{ status: 'expired' }]);
  expect(t.fake.prompts).toHaveLength(1);
  await restart(0);
  await advance(0);
  expect(t.fake.prompts).toHaveLength(0);
  expect((await list()).find((r) => r.id === rule.id)).toMatchObject({ used: 1, nextRunAt: start + 4 * hour });
  expect((await list()).find((r) => r.id === expired.id)).toMatchObject({ used: 0, status: 'ended' });
  report('changed', '变更报告');
  await advance(25 * minute);
  await idle();
  report('satisfied', '服务恢复');
  await advance(hour);
  await idle();
  await advance(4 * hour);
  expect((await runs(rule.id)).map((r) => r.status)).toEqual(['satisfied', 'changed', 'unchanged']);
  const [latest] = await runs(rule.id);
  if (!latest) throw new Error('Missing run');
  expect(t.app.services.assistant.transcript(id, 0).entries.at(-1)).toMatchObject({
    origin: { kind: 'schedule', ruleId: rule.id, runId: latest.id },
  });
  expect((await t.call(sessionRuleRunsOp, { id, ruleId: rule.id, runId: latest.id })).body.items).toMatchObject([
    { id: latest.id },
  ]);
  expect((await t.call(sessionRuleRunsOp, { id, ruleId: expired.id, runId: latest.id })).body.items).toHaveLength(0);
  const text = JSON.stringify(t.app.services.assistant.transcript(id, 0));
  expect(text).not.toMatch(/没有变化|检查的草稿/);
  expect(text.split('变更报告')).toHaveLength(2);
  expect(text.split('服务恢复')).toHaveLength(2);
  expect(t.fake.prompts).toHaveLength(2);
  expect((await list()).find((r) => r.id === rule.id)).toMatchObject({
    latest: { status: 'satisfied', report: { summary: '服务恢复' } },
    used: 3,
    status: 'ended',
    nextRunAt: null,
  });
});
it('离线时规则、记录和最近执行保留用量、隐藏报告费用，恢复联网显示原值', async () => {
  const rule = (await create()).body;
  report('changed', '进度变化');
  await act(rule.id, rule.revision, 'run');
  await idle();
  for (const offline of [false, true, false]) {
    await t.call(updateSettingsOp, { 'network.offline': offline });
    const expected = { tokens: 120, reportedCostUsd: offline ? null : 0.017 };
    expect((await runs(rule.id))[0]).toMatchObject(expected);
    expect((await list())[0]?.latest).toMatchObject(expected);
  }
});

it('手动试跑同键一次不计自动次数，失败的自动提交计次并暂停，旧修订不能重启', async () => {
  const rule = (await create({ ...spec, maxRuns: 2 })).body;
  const key = randomUUID();
  report('changed', '试跑结果');
  const manual = await act(rule.id, rule.revision, 'run', undefined, key);
  await idle();
  expect(manual.status).toBe(200);
  await act(rule.id, rule.revision, 'run', undefined, key);
  expect(t.fake.prompts).toHaveLength(1);
  expect((await list())[0]?.used).toBe(0);
  t.fake.enqueue(script().error('APIError', 'fixture error'));
  await advance(hour);
  await idle();
  const [paused] = await list();
  expect(paused).toMatchObject({ status: 'paused', used: 1, nextRunAt: null });
  if (!paused) throw new Error('Missing rule');
  await advance(2 * hour);
  expect((await act(rule.id, rule.revision, 'edit', spec)).status).toBe(409);
  const next = (await act(rule.id, paused.revision, 'resume')).body;
  expect(next.nextRunAt).toBe(clock.now() + hour);
  report('unchanged', '无变化');
  await advance(hour);
  await idle();
  expect((await list())[0]).toMatchObject({ status: 'ended', used: 2 });
  expect((await runs(rule.id)).map((r) => r.status)).toEqual(['unchanged', 'failed', 'changed']);
});
it.each(['missing', 'forged'] as const)('无合法回执必须暂停：%s', async (mode) => {
  const rule = (await create()).body;
  expect(t.app.services.assistant.get(id).activity).toMatchObject({ ruleCount: 1, nextAt: start + hour });
  if (mode === 'forged') report('satisfied', '伪造的满足', { forge: true });
  else t.fake.enqueue(script().text('猜测已恢复'));
  await advance(hour);
  await idle();
  expect((await list())[0]).toMatchObject({ status: 'paused', used: 1 });
  expect(t.app.services.assistant.get(id).activity).toMatchObject({ needsAttention: true, ruleCount: 1 });
  expect((await runs(rule.id))[0]).toMatchObject({ status: 'failed', problem: 'missing_report' });
  expect(JSON.stringify(t.app.services.assistant.transcript(id, 0))).not.toMatch(/猜测已恢复|伪造的满足/);
});
it('繁忙时仅一条待发，暂停和修改使旧计划失效，删除阻止一次性工作', async () => {
  const rule = (await create()).body;
  const held = holding();
  t.fake.enqueue(script().retry('保持繁忙'));
  await t.call(sendAssistantMessageOp, { id, text: '继续工作', context: { page: AssistantPage.Home, params: {} } });
  await held;
  for (let i = 0; i < 3; i++) await advance(hour);
  expect(await runs(rule.id)).toMatchObject([{ status: 'pending', missed: 2, dueAt: start + 3 * hour }]);
  const paused = (await act(rule.id, rule.revision, 'pause')).body;
  expect((await runs(rule.id))[0]?.status).toBe('cancelled');
  const once = (await create({ ...spec, frequency: { kind: 'once', delaySeconds: 5 } })).body;
  await advance(5_000);
  expect((await act(once.id, once.revision, 'delete')).status).toBe(200);
  t.fake.recoverModel();
  await idle();
  expect(t.fake.prompts).toHaveLength(1);
  await advance(5 * hour);
  const resumed = (await act(rule.id, paused.revision, 'resume')).body;
  expect(resumed.nextRunAt).toBe(clock.now() + hour);
  expect((await list()).length).toBe(1);
});
it('修改时已开始的执行按旧快照结束，旧结果不能停掉新规则。归档与删除不转移执行权', async () => {
  const rule = (await create()).body;
  const held = holding();
  report('satisfied', '旧条件完成', { hold: true });
  await advance(hour);
  await held;
  expect((await runs(rule.id))[0]?.status).toBe('running');
  const next = (await act(rule.id, rule.revision, 'edit', { ...spec, title: '修订', stopWhen: '全新条件' })).body;
  t.fake.recoverModel();
  await idle();
  expect((await runs(rule.id))[0]?.status).toBe('satisfied');
  expect((await list())[0]).toMatchObject({ id: rule.id, revision: next.revision, status: 'active', title: '修订' });
  await t.call(updateConversationOp, { id, archived: true });
  await t.call(updateConversationOp, { id, archived: false });
  await advance(hour * 2);
  expect((await list())[0]?.status).toBe('paused');
  expect(t.fake.prompts).toHaveLength(1);
  await t.call(changeAssistantAutomationOp, { id, action: 'resume', generation: 0 });
  await advance(hour);
  expect(t.fake.prompts).toHaveLength(1);
  await t.call(deleteConversationOp, { id });
  expect((await t.call(sessionRulesOp, {})).body.items).toEqual([]);
});
it('延迟等待被插话取代，独立一次性检查仍只执行一轮', async () => {
  t.fake.enqueue(
    script().callAppTool('wait_for_sessions', {
      mode: 'time',
      delaySeconds: 600,
      reason: '等一会',
      resumeInstruction: '过时的请求',
    }),
  );
  const send = (text: string) =>
    t.call(sendAssistantMessageOp, { id, text, context: { page: AssistantPage.Home, params: {} } });
  await send('十分钟后继续');
  await idle();
  const rule = (
    await create({
      ...spec,
      changesOnly: false,
      frequency: { kind: 'once', at: new Date(start + minute).toISOString() },
    })
  ).body;
  await send('改为现在继续');
  await idle();
  report('unchanged', '本次结果');
  await advance(minute);
  await idle();
  await advance(hour);
  expect(t.fake.prompts).toHaveLength(3);
  expect(t.fake.prompts.at(-1)?.text).not.toContain('过时的请求');
  expect(await runs(rule.id)).toMatchObject([{ status: 'unchanged', revision: 1 }]);
  expect((await list())[0]).toMatchObject({ status: 'ended', nextRunAt: null });
});

it('完全访问也不能悄悄创建独立任务。允许用户只改本次规则，不得授予长期审批', async () => {
  await t.call(setConversationPermissionModeOp, { id, permissionMode: PermissionMode.Full });
  t.fake.enqueue(script().callAppTool('manage_session_schedule', { action: 'create', spec }).text('请确认'));
  await t.call(sendAssistantMessageOp, { id, text: '按小时检查', context: { page: AssistantPage.Home, params: {} } });
  await idle();
  expect(await list()).toEqual([]);
  const pending = (await t.call(listConfirmationsOp, { id })).body.items;
  expect(pending).toHaveLength(1);
  const first = pending[0];
  if (!first) throw new Error('Missing confirmation');
  expect(first.input).toMatchObject({ id, action: 'create', spec });
  expect((await t.call(confirmAssistantCallOp, { id: first.id, alwaysAllow: true })).status).toBe(400);
  const approved = await t.call(confirmAssistantCallOp, {
    id: first.id,
    ruleSpec: { ...spec, title: '调整频率', frequency: { kind: 'interval', minutes: 30 } },
  });
  expect(approved.body.result?.ok).toBe(true);
  await idle();
  expect(await list()).toMatchObject([{ title: '调整频率', nextRunAt: start + 30 * minute }]);
  expect((await t.call(confirmAssistantCallOp, { id: first.id })).status).toBe(409);
});
it('运行中错过下一期只记跳过，停止本次后不再自动跑', async () => {
  const rule = (await create({ ...spec, frequency: { kind: 'interval', minutes: 1 } })).body;
  const held = holding();
  report('unchanged', '在途回执', { hold: true });
  await advance(minute);
  await held;
  await advance(minute);
  const rows = await runs(rule.id);
  expect(rows.map((row) => row.status)).toEqual(['skipped', 'running']);
  const runId = rows[1]?.id;
  expect((await list())[0]).toMatchObject({ latest: { status: 'skipped' }, openRun: { id: runId, status: 'running' } });
  const stop = await t.call(changeSessionRuleOp, {
    id,
    action: 'stop',
    clientKey: randomUUID(),
    ruleId: rule.id,
    revision: rule.revision,
    runId,
  });
  expect(stop.status).toBe(200);
  await idle();
  await advance(hour);
  expect(t.fake.prompts).toHaveLength(1);
  expect((await list())[0]).toMatchObject({ status: 'paused', used: 1 });
  expect((await runs(rule.id))[1]).toMatchObject({ status: 'interrupted', report: null });
});
it('暂停后在途回执只写当前记录。一次失败可以手动重试，不复用前一回执', async () => {
  const first = (await create()).body;
  const held = holding();
  report('satisfied', '先暂停再返回', { hold: true });
  await advance(hour);
  await held;
  await act(first.id, first.revision, 'pause');
  t.fake.recoverModel();
  await idle();
  expect((await runs(first.id))[0]?.status).toBe('satisfied');
  expect((await list())[0]?.status).toBe('paused');
  expect(JSON.stringify(t.app.services.assistant.transcript(id, 0))).not.toContain('先暂停再返回');
  const second = (await create({ ...spec, frequency: { kind: 'once', delaySeconds: 30 }, stopWhen: undefined })).body;
  report('satisfied', '无停止条件，越权');
  await advance(30_000);
  await idle();
  const paused = (await list())[0];
  if (!paused) throw new Error('Missing rule');
  expect(paused).toMatchObject({ id: second.id, used: 1, status: 'paused' });
  report('changed', '重试成功');
  await act(second.id, paused.revision, 'run');
  await idle();
  expect((await list())[0]).toMatchObject({ id: second.id, used: 1, status: 'ended' });
  expect((await runs(second.id)).map((r) => r.status)).toEqual(['changed', 'failed']);
  await t.call(sendAssistantMessageOp, {
    id,
    text: '当前还在运行吗？',
    context: { page: AssistantPage.Home, params: {} },
  });
  await idle();
  const state = t.fake.prompts.at(-1)?.system;
  expect(state).toContain('重试成功');
  expect(state).not.toContain('先暂停再返回');
  expect(state).not.toContain('无停止条件，越权');
});
it('换时区后只重算日历，绝对时刻不动；过期时间和不带时区的绝对时刻被拒绝', async () => {
  const absolute = new Date(start + minute).toISOString();
  const calendar = (await create({ ...spec, frequency: { kind: 'weekly', weekdays: [1], time: '20:00' } })).body;
  const once = (await create({ ...spec, frequency: { kind: 'once', at: absolute } })).body;
  const { dataDir } = t;
  await t.close();
  t = await createTestApp({ clock, dataDir, timeZone: 'Asia/Tokyo' });
  const all = await list();
  expect(all.find((r) => r.id === calendar.id)?.nextRunAt).toBe(start + 2 * hour);
  expect(all.find((r) => r.id === once.id)?.nextRunAt).toBe(start + minute);
  expect((await create({ ...spec, frequency: { kind: 'once', at: new Date(start).toISOString() } })).status).toBe(409);
  expect((await create({ ...spec, frequency: { kind: 'once', at: '2026-02-02T17:30:00' } })).status).toBe(400);
});

it('单槽且和旧固定流程同刻到期，检查仅送一次，固定流程仍产生一个普通任务', async () => {
  const { dataDir } = t;
  await t.close();
  t = await createTestApp({ clock, dataDir, timeZone: 'UTC' });
  const { project } = await addProject(t, { checkCommand: null });
  const schedule = (
    await t.call(createScheduleOp, {
      projectId: project.id,
      workflowKey: 'code_review',
      requirement: '同刻固定审查',
      frequency: { kind: 'daily', time: '10:00' },
    })
  ).body;
  const rule = (await create()).body;
  report('satisfied', '首期就绪');
  t.fake.enqueue(script().callTool('submit_result', { summary: '固定流程通过' }), { title: 'T-1 · 代码审查' });
  const review = taskReaches(t, 'review');
  await advance(hour);
  await review;
  await idle();
  await t.fake.settled();
  expect(await runs(rule.id)).toMatchObject([{ status: 'satisfied', dueAt: start + hour }]);
  expect((await t.call(getScheduleOp, { id: schedule.id })).body.runs).toMatchObject([
    { outcome: 'started', dueAt: start + hour },
  ]);
});
it.each([
  ['2026-03-08T05:00Z', '02:30', '2026-03-08T07:30Z', '2026-03-09T06:30Z'],
  ['2026-11-01T04:00Z', '01:30', '2026-11-01T05:30Z', '2026-11-02T06:30Z'],
])('每日任务遵循纽约夏令时：%s', async (from, time, at, next) => {
  const { dataDir } = t;
  await t.close();
  clock = createFakeClock(Date.parse(from));
  t = await createTestApp({ clock, dataDir, timeZone: 'America/New_York' });
  const rule = (await create({ ...spec, frequency: { kind: 'daily', time } })).body;
  expect(rule.nextRunAt).toBe(Date.parse(at));
  report('unchanged', '无变化');
  await advance(Date.parse(at) - clock.now());
  await idle();
  expect((await list())[0]?.nextRunAt).toBe(Date.parse(next));
  expect(await runs(rule.id)).toHaveLength(1);
});
