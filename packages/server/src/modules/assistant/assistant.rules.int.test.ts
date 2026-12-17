import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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
import { sessionProbe } from '../../../test/helpers/session-probe.ts';
import { addProject, taskReaches } from '../../../test/helpers/tasks.ts';
import { OpencodeEventType } from '../opencode/index.ts';

const minute = 60_000,
  hour = 60 * minute;
const start = Date.parse('2026-02-02T09:00:00Z');
let t: TestApp, id: string, clock: FakeClock;
let probe: Awaited<ReturnType<typeof sessionProbe>>;
let spec: RuleSpec;
const base: RuleSpec = {
  title: '健康检查',
  instruction: '检查服务，只汇报变化',
  frequency: { kind: 'interval', minutes: 60 },
  changesOnly: true,
  stopWhen: '服务恢复',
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
async function restart(ms: number, fake?: TestApp['fake']) {
  const { dataDir } = t;
  await t.close();
  clock = createFakeClock(clock.now() + ms);
  t = await createTestApp({ dataDir, clock, ...(fake && { fake }) });
}
function report(
  disposition: ReportDisposition,
  text: string,
  options: { forge?: boolean; hold?: boolean; fake?: TestApp['fake'] } = {},
) {
  probe.respond(disposition === 'satisfied' ? 200 : 503);
  const fake = options.fake ?? t.fake;
  const prompt = fake.promptAssistant.bind(fake);
  vi.spyOn(fake, 'promptAssistant').mockImplementationOnce((input) => {
    const { runId, revision } = JSON.parse(input.text);
    const model = script().callAppTool('report_schedule_result', {
      runId: options.forge ? 'not-this-run' : runId,
      revision,
      disposition,
      summary: text,
      evidence: 'HTTP ' + (disposition === 'satisfied' ? 200 : 503),
    });
    if (options.hold) model.retry('等待测试屏障');
    fake.enqueue(model.text('检查的草稿不应进入会话').usage(100, 20, 0.017));
    return prompt(input);
  });
}
beforeEach(async () => {
  clock = createFakeClock(start);
  probe = await sessionProbe(clock);
  spec = { ...base, check: probe.service };
  t = await createTestApp({ clock });
  await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1 });
  id = (await t.call(createConversationOp, { title: '监测' })).body.id;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await t.close();
  await probe.close();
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
  expect(text.split('HTTP 503')).toHaveLength(2);
  expect(text.split('HTTP 200')).toHaveLength(2);
  expect(text).not.toMatch(/变更报告|服务恢复/);
  expect(t.fake.prompts).toHaveLength(2);
  expect((await list()).find((r) => r.id === rule.id)).toMatchObject({
    latest: {
      status: 'satisfied',
      report: { summary: 'health · success', evidence: expect.stringContaining('HTTP 200') },
      observation: { http: 200 },
    },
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
  const next = (await act(rule.id, rule.revision, 'edit', { ...spec, title: '修订', stopWhen: 'HTTP 502' })).body;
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
      onWake: 'remind',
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
  expect(state).toContain('health · failure');
  expect(state).not.toContain('重试成功');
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

const once = (delaySeconds: number, title = '检查一次'): RuleSpec => ({
  ...spec,
  title,
  frequency: { kind: 'once', delaySeconds },
});
function inspectPlan(ruleId: string) {
  const db = new DatabaseSync(join(t.dataDir, 'app.db'), { readOnly: true });
  try {
    return db.prepare('SELECT wake_at,next_run_at FROM assistant_session_rules WHERE id=?').get(ruleId);
  } finally {
    db.close();
  }
}
it.each(['unchanged', 'changed', 'failed', 'blocked', 'satisfied', 'missing'] as const)(
  'R2 未来一次性试跑 %s 后冷启，到点只能自动执行一次',
  async (disposition) => {
    const rule = (await create(once(600))).body;
    const key = randomUUID();
    if (disposition === 'missing') t.fake.enqueue(script().error('APIError', 'synthetic model failure'));
    else report(disposition, '试跑报告');
    expect((await act(rule.id, rule.revision, 'run', undefined, key)).status).toBe(200);
    await idle();
    expect((await act(rule.id, rule.revision, 'run', undefined, key)).status).toBe(200);
    expect(t.fake.prompts).toHaveLength(1);
    expect(await runs(rule.id)).toMatchObject([
      { trigger: 'manual', status: disposition === 'missing' ? 'failed' : disposition },
    ]);
    const final = disposition === 'satisfied';
    expect((await list())[0]).toMatchObject({
      used: 0,
      status: final ? 'ended' : 'active',
      nextRunAt: final ? null : start + 600000,
    });
    await restart(5 * minute);
    if (!final) report('changed', '自动报告');
    await advance(5 * minute);
    await idle();
    await advance(hour);
    await idle();
    expect(t.fake.prompts).toHaveLength(final ? 0 : 1);
    expect((await list())[0]).toMatchObject({ used: Number(!final), status: 'ended', nextRunAt: null });
    if (!final) expect((await runs(rule.id))[0]).toMatchObject({ status: 'changed', dueAt: start + 600000 });
  },
);
it.each(['old_success', 'old_failure', 'manual', 'delete', 'pause', 'edit_again', 'deadline', 'restart'] as const)(
  'S3 R3 占用跨越唯一触发时刻，释放时重新核验（%s）',
  async (mode) => {
    const trial = mode === 'manual';
    const rule = (await create(trial ? once(5) : spec)).body;
    const ready = holding();
    report(mode === 'old_failure' ? 'failed' : trial ? 'unchanged' : 'satisfied', '上一轮回执', { hold: true });
    if (trial) await act(rule.id, rule.revision, 'run');
    else await advance(hour);
    await ready;
    const due = clock.now() + 5000;
    const pending = trial
      ? rule
      : (
          await act(rule.id, rule.revision, 'edit', {
            ...once(5, '修订后检查'),
            ...(mode === 'deadline' && { endAt: due + 1000 }),
          })
        ).body;
    expect(pending.nextRunAt).toBe(due);
    await advance(5000);
    await advance(0);
    expect(inspectPlan(rule.id)).toMatchObject({ next_run_at: due, wake_at: mode === 'deadline' ? due + 1000 : null });
    expect((await runs(rule.id)).map((r) => r.status)).toEqual(['running']);
    expect((await act(rule.id, pending.revision, 'run')).status).toBe(409);
    if (mode === 'pause' || mode === 'delete') await act(rule.id, pending.revision, mode);
    if (mode === 'edit_again') await act(rule.id, pending.revision, 'edit', once(8, '第三版'));
    if (mode === 'deadline') await advance(1000);
    const valid = !['delete', 'pause', 'deadline'].includes(mode);
    const reboot = mode === 'restart';
    if (reboot) {
      // 跨重启保留真实运行时的会话命名空间，否则旧会话清理会与从 1 开始的伪 ID 碰撞。
      const fake = t.fake;
      report('changed', '重启后补跑', { fake });
      await restart(2000, fake);
      fake.recoverModel();
    } else if (valid) report('changed', '本次有效');
    if (!reboot) t.fake.recoverModel();
    await idle();
    if (mode === 'edit_again') await advance(8000);
    await advance(0);
    await idle();
    await advance(minute);
    await idle();
    await restart(0);
    await advance(hour);
    await idle();
    const history = await runs(rule.id);
    expect(t.fake.prompts).toHaveLength(0);
    expect(history.filter((r) => r.status === 'changed')).toHaveLength(Number(valid));
    expect(history.some((r) => r.status === 'skipped')).toBe(false);
    if (valid) {
      expect(history[0]).toMatchObject({
        dueAt: mode === 'edit_again' ? due + 8000 : due,
        revision: pending.revision + Number(mode === 'edit_again'),
        status: 'changed',
      });
      expect((await list())[0]).toMatchObject({ status: 'ended', used: 1, nextRunAt: null, openRun: null });
    } else if (mode === 'delete') expect(await list()).toEqual([]);
    else
      expect((await list())[0]).toMatchObject({
        used: 0,
        status: mode === 'deadline' ? 'ended' : 'paused',
        openRun: null,
      });
  },
);
it('R2 失败重试链接到已失败的自动检查，释放前并发试跑不重入', async () => {
  const rule = (await create(once(2))).body;
  report('failed', '服务异常');
  await advance(2000);
  await idle();
  const [pending] = await list(),
    [failed] = await runs(rule.id);
  if (!pending || !failed) throw new Error('Missing failure');
  const gate = holding();
  report('changed', '重试完成', { hold: true });
  const args = {
    id,
    ruleId: rule.id,
    revision: pending.revision,
    action: 'run' as const,
    clientKey: randomUUID(),
    runId: failed.id,
  };
  expect((await t.call(changeSessionRuleOp, args)).status).toBe(200);
  await gate;
  expect((await t.call(changeSessionRuleOp, { ...args, clientKey: randomUUID() })).status).toBe(409);
  t.fake.recoverModel();
  await idle();
  await advance(hour);
  expect(await runs(rule.id)).toMatchObject([
    { trigger: 'manual', retryOf: failed.id, status: 'changed' },
    { id: failed.id, status: 'failed' },
  ]);
  expect((await list())[0]).toMatchObject({ status: 'ended', used: 1 });
  expect(t.fake.prompts).toHaveLength(2);
});

function mutate(sql: string, ...params: (string | number)[]) {
  const raw = new DatabaseSync(join(t.dataDir, 'app.db'));
  try {
    return raw.prepare(sql).run(...params);
  } finally {
    raw.close();
  }
}
it.each([
  ['syntax', '{"title":"private-sentinel",'],
  ['version', JSON.stringify({ ...once(5), version: 27, instruction: 'private-sentinel' })],
  ['enum', JSON.stringify({ ...once(5), frequency: { kind: 'other' }, instruction: 'private-sentinel' })],
  ['structure', JSON.stringify({ title: 'private-sentinel', frequency: { kind: 'interval', minutes: 2 } })],
] as const)('S5 冷启动隔离损坏规则 %s，同一批两条合法计划照常运行，重新保存后可恢复', async (reason, value) => {
  const earlier = (await create(once(5, '前一条'))).body;
  const broken = (await create(once(5, '坏行'))).body;
  const later = (await create(once(5, '后一条'))).body;
  mutate('UPDATE assistant_session_rules SET spec=? WHERE id=?', value, broken.id);
  const before = await t.call(sessionRulesOp, { id });
  expect(before.status).toBe(200);
  expect(before.raw.body.includes('private-sentinel')).toBe(false);
  expect(before.body.items.find((x) => x.id === broken.id)).toMatchObject({
    spec: null,
    issue: { field: 'spec', reason },
  });
  await restart(1000);
  report('changed', '第一项');
  report('changed', '第二项');
  await advance(4000);
  await vi.waitFor(async () => expect((await list()).filter((x) => x.status === 'ended')).toHaveLength(2));
  expect(new Set(t.fake.prompts.map((p) => JSON.parse(p.text).ruleId))).toEqual(new Set([earlier.id, later.id]));
  const problem = (await list()).find((x) => x.id === broken.id);
  if (!problem) throw new Error('Missing damaged rule');
  expect(problem).toMatchObject({
    status: 'paused',
    spec: null,
    issue: { field: 'spec', reason },
    used: 0,
    nextRunAt: null,
  });
  expect(inspectPlan(broken.id)).toMatchObject({ wake_at: null });
  expect(JSON.stringify(t.logs).includes('private-sentinel')).toBe(false);
  expect((await act(broken.id, problem.revision, 'run')).status).toBe(409);
  await advance(5000);
  expect(await runs(broken.id)).toEqual([]);
  const repaired = await act(broken.id, problem.revision, 'edit', spec);
  expect(repaired.body).toMatchObject({ spec, status: 'paused' });
  expect((await act(broken.id, repaired.body.revision, 'resume')).body).toMatchObject({
    status: 'active',
    nextRunAt: clock.now() + hour,
  });
});
it.each(['spec', 'report', 'reference'] as const)('S5 历史 %s 非法时不带入下一轮，仍能查看正常记录', async (field) => {
  const rule = (await create()).body;
  report('changed', '已验证结果');
  await advance(hour);
  await idle();
  const [first] = await runs(rule.id);
  if (!first) throw new Error('Missing previous check');
  if (field === 'spec')
    mutate('UPDATE assistant_session_rule_runs SET spec=? WHERE id=?', '{"instruction":"private-sentinel"', first.id);
  else
    mutate(
      'UPDATE assistant_session_rule_runs SET report=? WHERE id=?',
      JSON.stringify({
        ...first.report,
        ...(field === 'reference' ? { runId: 'unknown' } : { disposition: 'unsupported' }),
        evidence: 'private-sentinel',
      }),
      first.id,
    );
  await restart(1000);
  const history = await t.call(sessionRuleRunsOp, { id, ruleId: rule.id });
  expect(history.status).toBe(200);
  expect(history.body.items[0]).toMatchObject({
    issue: {
      field: field === 'spec' ? 'spec' : 'report',
      reason: field === 'spec' ? 'syntax' : field === 'reference' ? 'reference' : 'enum',
    },
    report: null,
  });
  expect(history.raw.body.includes('private-sentinel')).toBe(false);
  report('changed', '有效的新一轮');
  await advance(hour);
  await idle();
  expect(t.fake.prompts).toHaveLength(1);
  expect(t.fake.prompts[0]?.text.includes('private-sentinel')).toBe(false);
  expect(JSON.parse(t.fake.prompts[0]?.text ?? '{}').previous).toBeNull();
  expect(await runs(rule.id)).toMatchObject([{ status: 'changed' }, { report: null }]);
});
it('S5 领取前损坏快照不调用模型，恢复时同时关闭失效投递', async () => {
  const rule = (await create(once(2))).body;
  await t.call(changeAssistantAutomationOp, { id, generation: 0, action: 'pause' });
  await advance(2000);
  const [queued] = await runs(rule.id);
  if (!queued) throw new Error('Missing queued run');
  mutate('UPDATE assistant_session_rule_runs SET spec=? WHERE id=?', '{"title":"private-sentinel"', queued.id);
  await restart(0);
  await t.call(changeAssistantAutomationOp, { id, generation: 0, action: 'resume' });
  await advance(minute);
  expect(t.fake.prompts).toHaveLength(0);
  expect((await list())[0]).toMatchObject({
    id: rule.id,
    status: 'paused',
    openRun: null,
    latest: { status: 'failed', issue: { field: 'spec', reason: 'syntax' } },
  });
  expect(t.app.services.assistant.automationState(id).deliveries).toMatchObject([{ status: 'cancelled' }]);
});
it('S3 旧库误记跳过的唯一时刻，冷启修复且保留跳过审计', async () => {
  const onceRule = (await create(once(2))).body;
  mutate('UPDATE assistant_session_rules SET next_run_at=NULL,wake_at=NULL WHERE id=?', onceRule.id);
  mutate(
    "INSERT INTO assistant_session_rule_runs(id,rule_id,revision,spec,status,run_trigger,due_at,missed,finished_at,problem) SELECT ?,id,revision,spec,'skipped','on_time',?,0,?,'overlap' FROM assistant_session_rules WHERE id=?",
    randomUUID(),
    start + 2000,
    start + 2000,
    onceRule.id,
  );
  await restart(4000);
  report('changed', '可用时补齐');
  await advance(0);
  await idle();
  expect(t.fake.prompts).toHaveLength(1);
  expect(await runs(onceRule.id)).toMatchObject([{ status: 'changed', dueAt: start + 2000 }, { status: 'skipped' }]);
  await restart(0);
  await advance(hour);
  expect(t.fake.prompts).toHaveLength(0);
});

it.each(['trial', 'scheduled'] as const)('S-B 两次重试按最早触发结算，冷启不重排唯一时刻（%s）', async (origin) => {
  const trial = origin === 'trial';
  const rule = (await create(once(600))).body;
  const due = start + 600000;
  report('failed', '第一次失败');
  if (trial) expect((await act(rule.id, rule.revision, 'run')).status).toBe(200);
  else await advance(600000);
  await idle();
  if (trial) expect((await act(rule.id, rule.revision, 'pause')).status).toBe(200);
  for (const result of ['failed', 'unchanged'] as const) {
    const [failed] = await runs(rule.id),
      [paused] = await list();
    if (!failed || !paused) throw new Error('Missing run');
    expect(paused.status).toBe('paused');
    report(result, '重新核对');
    const sent = await t.call(changeSessionRuleOp, {
      id,
      action: 'run',
      revision: paused.revision,
      ruleId: rule.id,
      runId: failed.id,
      clientKey: randomUUID(),
    });
    expect(sent.status).toBe(200);
    await idle();
    expect((await runs(rule.id))[0]).toMatchObject({ trigger: 'manual', retryOf: failed.id, status: result });
    await restart(minute);
  }
  const [after] = await list();
  if (!after) throw new Error('Missing rule');
  expect(after).toMatchObject({ status: trial ? 'paused' : 'ended', used: trial ? 0 : 1 });
  if (trial) {
    const resumed = await act(rule.id, after.revision, 'resume');
    expect(resumed.body.nextRunAt).toBe(due);
    report('changed', '正式核对');
    await advance(due - clock.now());
    await idle();
    expect((await runs(rule.id))[0]).toMatchObject({ dueAt: due, status: 'changed', trigger: 'on_time' });
  }
  await advance(hour);
  expect((await runs(rule.id)).filter((r) => r.trigger !== 'manual')).toHaveLength(1);
  expect((await list())[0]).toMatchObject({ used: 1, status: 'ended' });
});

it('R-E 用户确认时新增的地址只保存在用户侧，回执和后续查询均不含该地址', async () => {
  t.fake.enqueue(script().callAppTool('manage_session_schedule', { action: 'create', spec: base }).text('待确认'));
  await t.call(sendAssistantMessageOp, { id, text: '定时核对', context: { page: 'home', params: {} } });
  await idle();
  const [approval] = (await t.call(listConfirmationsOp, { id })).body.items;
  if (!approval) throw new Error('Missing proposal');
  const unique = randomUUID(),
    address = 'https://example.invalid/' + unique;
  const check = { kind: 'service' as const, id: 'gateway', url: address };
  const confirmed = await t.call(confirmAssistantCallOp, {
    id: approval.id,
    ruleSpec: { ...spec, title: '检查服务', instruction: '定时核对 ' + address, stopWhen: '服务恢复', check },
  });
  expect(confirmed.body.result).toMatchObject({ ok: true, output: { spec: { check } } });
  await idle();
  expect((await list())[0]?.spec?.check).toEqual(check);
  t.fake.enqueue(script().callAppTool('manage_session_schedule', { action: 'list' }).text('核对完毕'));
  await t.call(sendAssistantMessageOp, { id, text: '看计划', context: { page: 'home', params: {} } });
  await idle();
  expect(t.fake.prompts.length).toBeGreaterThanOrEqual(3);
  expect(t.fake.prompts[1]?.text).toContain('gateway');
  expect(JSON.stringify(t.fake.prompts.map((p) => [p.text, p.system]))).not.toContain(unique);
  expect(JSON.stringify(t.fake.toolCalls.map((c) => c.result))).not.toContain(unique);
});
it.each(['direct', 'edit'] as const)(
  'R-H 日历提议按预览时区确认，冲突不消耗提议，切到新时区后只创建一次（%s）',
  async (mode) => {
    const proposed = { ...spec, frequency: { kind: 'daily' as const, time: '20:00' } };
    t.fake.enqueue(
      script().callAppTool('manage_session_schedule', { action: 'create', spec: proposed }).text('请核对'),
    );
    await t.call(sendAssistantMessageOp, { id, text: '每天核对', context: { page: 'home', params: {} } });
    await idle();
    const [approval] = (await t.call(listConfirmationsOp, { id })).body.items;
    if (!approval) throw new Error('Missing confirmation');
    const { dataDir, fake } = t;
    const before = fake.prompts.length;
    await t.close();
    t = await createTestApp({ dataDir, clock, timeZone: 'Asia/Tokyo', fake });
    const input = {
      id: approval.id,
      ...(mode === 'edit' && {
        ruleSpec: { ...spec, title: '改后标题', frequency: { kind: 'weekly' as const, time: '19:00', weekdays: [1] } },
      }),
    };
    expect((await t.call(confirmAssistantCallOp, { ...input, expectedZone: 'UTC' })).status).toBe(409);
    expect((await t.call(confirmAssistantCallOp, input)).status).toBe(409);
    expect(await list()).toHaveLength(0);
    expect((await t.call(listConfirmationsOp, { id })).body.items).toMatchObject([
      { id: approval.id, status: 'pending', input: { spec: proposed } },
    ]);
    expect(t.fake.prompts).toHaveLength(before);
    const fresh = { ...input, expectedZone: 'Asia/Tokyo' };
    const confirmed = await t.call(confirmAssistantCallOp, fresh);
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.result?.ok).toBe(true);
    await idle();
    expect((await t.call(confirmAssistantCallOp, fresh)).status).toBe(409);
    expect(await list()).toMatchObject([
      {
        title: mode === 'edit' ? '改后标题' : spec.title,
        zone: 'Asia/Tokyo',
        nextRunAt: start + (mode === 'edit' ? 1 : 2) * hour,
      },
    ]);
  },
);

it.each(['edit', 'delete', 'scope'] as const)(
  'R5 恢复提议只确认原会话仍有权限的该版规则，%s 后冲突不消费提议',
  async (action) => {
    const first = (
      await create({ ...spec, check: { kind: 'service', id: 'payment', url: 'https://payments.example.invalid/' } })
    ).body;
    const paused = (await act(first.id, first.revision, 'pause')).body;
    t.fake.enqueue(
      script()
        .callAppTool('manage_session_schedule', { action: 'resume', ruleId: first.id, revision: paused.revision })
        .text('请核对'),
    );
    await t.call(sendAssistantMessageOp, { id, text: '恢复检查', context: { page: 'home', params: {} } });
    await idle();
    const [approval] = (await t.call(listConfirmationsOp, { id })).body.items;
    if (!approval) throw new Error('Missing confirmation');
    const preview = () => t.call(sessionRulesOp, { id, ruleId: first.id });
    const initial = await preview();
    expect(initial.body.items).toMatchObject([{ revision: paused.revision, spec: paused.spec }]);
    const other = (await t.call(createConversationOp, {})).body.id;
    expect((await t.call(sessionRulesOp, { id: other, ruleId: first.id })).status).toBeGreaterThanOrEqual(400);
    if (action === 'scope') mutate('UPDATE assistant_session_rules SET scope_hash=? WHERE id=?', 'expired', first.id);
    else await act(first.id, paused.revision, action, action === 'edit' ? { ...spec, title: '新对象' } : undefined);
    expect(
      (await t.call(confirmAssistantCallOp, { id: approval.id, expectedZone: initial.body.zone })).status,
    ).toBeGreaterThanOrEqual(400);
    expect((await t.call(listConfirmationsOp, { id })).body.items).toMatchObject([
      { id: approval.id, status: 'pending' },
    ]);
    if (action === 'edit')
      expect((await preview()).body.items).toMatchObject([
        { status: 'paused', title: '新对象', revision: paused.revision + 1 },
      ]);
    else expect((await preview()).status).toBeGreaterThanOrEqual(400);
  },
);
