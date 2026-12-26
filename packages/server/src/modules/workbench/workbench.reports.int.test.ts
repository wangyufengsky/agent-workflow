import {
  appendWorkbenchJournalOp,
  BUILTIN_DAILY_STANDARD_TEMPLATE_ID,
  BUILTIN_WEEKLY_TECH_TEMPLATE_ID,
  deleteWorkbenchReportOp,
  ErrorCode,
  finalizeWorkbenchReportOp,
  generateWorkbenchReportOp,
  getWorkbenchDayOp,
  getWorkbenchReportOp,
  listWorkbenchReportsOp,
  listWorkbenchTodosOp,
  ServerEventType,
  saveWorkbenchJournalOp,
  saveWorkbenchReportDraftOp,
  updateSettingsOp,
  updateWorkbenchReportOp,
  upsertWorkbenchTodoOp,
  WorkbenchReportTrigger,
} from '@aw/shared';
import { afterEach, expect, it, vi } from 'vitest';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { createFakeClock } from '../../../test/helpers/clock.ts';
import { addProject } from '../../../test/helpers/tasks.ts';
import { runGit } from '../git/index.ts';

const date = '2026-12-25';
const daily = { kind: 'daily', periodStart: date, periodEnd: date } as const;
const weekly = { kind: 'weekly', periodStart: '2026-12-21', periodEnd: '2026-12-27' } as const;
const content = '发布阻塞，退款接口联调失败';
const result = { title: '退款核验', content, evidenceKeys: ['journal:' + date], tomorrowSuggestions: [] };
let app: TestApp | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function setup() {
  const clock = createFakeClock(Date.parse(date + 'T18:28:00Z'));
  const t = await createTestApp({ clock, timeZone: 'UTC' });
  app = t;
  const drafted: string[] = [];
  t.app.events.subscribe((event) => {
    if (event.type === ServerEventType.WorkbenchReportDrafted) drafted.push(event.data.reportId);
  });
  await t.call(appendWorkbenchJournalOp, { date, content });
  t.fake.promptDocument = async () => JSON.stringify(result);
  return { t, clock, drafted };
}

it.each([
  ['断开', 'disconnect', 503],
  ['超时', 'timeout', 504],
  ['空响应', '', 502],
  ['错误对象', '{"error":"文档整理失败"}', 502],
  ['残缺 JSON', '{"content":"不应入库"', 502],
  ['空白正文', JSON.stringify({ ...result, content: '  ' }), 502],
  ['同时返回错误与正文', JSON.stringify({ ...result, error: '该次整理已失败' }), 502],
  ['无效引用', JSON.stringify({ ...result, evidenceKeys: ['todo:missing'] }), 502],
  ['伪造来源', JSON.stringify({ ...result, trigger: 'schedule' }), 502],
] as const)('05 · %s 不发布成功、不修改旧稿和待办，主动恢复后使用实际证据', async (_label, failure, status) => {
  const { t, clock, drafted } = await setup();
  const todo = (await t.call(upsertWorkbenchTodoOp, { date, title: '查明退款原因' })).body;
  const before = (await t.call(generateWorkbenchReportOp, daily)).body;
  const target = { ...daily, reportId: before.id, updatedAt: before.updatedAt };
  clock.advance(500);
  const connected = t.fake.isConnected;
  t.fake.isConnected = () => failure !== 'disconnect';
  t.fake.promptDocument = async () => {
    if (failure === 'timeout') throw new DOMException('Document timeout', 'TimeoutError');
    return failure;
  };
  const response = await t.call(generateWorkbenchReportOp, target);
  expect(response.status).toBe(status);
  expect((await t.call(getWorkbenchReportOp, { id: before.id })).body).toEqual(before);
  expect((await t.call(listWorkbenchTodosOp, { date })).body.items).toEqual([todo]);
  expect(drafted).toEqual([before.id]);
  t.fake.isConnected = connected;
  let text = '';
  t.fake.promptDocument = async (input) => {
    text = input.text;
    return JSON.stringify({
      ...result,
      content: '风险与阻塞\n' + content,
      evidenceKeys: ['journal:' + date, 'todo:' + todo.id],
    });
  };
  const saved = (await t.call(generateWorkbenchReportOp, target)).body;
  expect(text).toContain(content);
  expect(text).toContain(todo.id);
  expect(text).not.toContain('baseline');
  expect(saved).toMatchObject({
    id: before.id,
    content: '风险与阻塞\n' + content,
    trigger: WorkbenchReportTrigger.Manual,
    sourceConversationId: null,
  });
  expect(saved.evidence.map((item) => item.ref)).toEqual([date, todo.id]);
  expect(drafted).toEqual([before.id, before.id]);
});

it('05 · 首次生成没有可用事实或模型失败均不建报告', async () => {
  const { t, drafted } = await setup();
  const prompt = vi.fn(async () => '{"error":"文档整理失败"}');
  t.fake.promptDocument = prompt;
  const day = '2026-12-24';
  expect((await t.call(generateWorkbenchReportOp, { kind: 'daily', periodStart: day, periodEnd: day })).status).toBe(
    400,
  );
  expect(prompt).not.toHaveBeenCalled();
  expect((await t.call(generateWorkbenchReportOp, daily)).status).toBe(502);
  expect((await t.call(listWorkbenchReportsOp, {})).body.items).toEqual([]);
  expect(drafted).toEqual([]);
});

it.each(['编辑', '定稿', '删除'] as const)('01 · 生成期间%s原报告，旧输出不得写回', async (action) => {
  const { t, drafted } = await setup();
  const { body: before } = await t.call(generateWorkbenchReportOp, daily);
  const start = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<string>();
  t.fake.promptDocument = async () => {
    start.resolve();
    return finish.promise;
  };
  const request = t.call(generateWorkbenchReportOp, { ...daily, reportId: before.id, updatedAt: before.updatedAt });
  await start.promise;
  const target = { id: before.id, updatedAt: before.updatedAt };
  if (action === '编辑')
    expect((await t.call(updateWorkbenchReportOp, { ...target, content: '未上线，请勿发群' })).status).toBe(200);
  else if (action === '定稿') expect((await t.call(finalizeWorkbenchReportOp, target)).status).toBe(200);
  else expect((await t.call(deleteWorkbenchReportOp, { id: before.id })).status).toBe(204);
  const actual = (await t.call(listWorkbenchReportsOp, {})).body.items;
  finish.resolve(JSON.stringify({ ...result, content: '过期的模型输出' }));
  expect((await request).status).toBe(action === '删除' ? 404 : 409);
  expect((await t.call(listWorkbenchReportsOp, {})).body.items).toEqual(actual);
  expect(drafted).toEqual([before.id]);
});

it('01 · 首次同时整理只建一份，失败者不产生新 ID，手改后主动覆盖须指明旧版本且继续受保护', async () => {
  const { t, drafted } = await setup();
  const start = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<string>();
  t.fake.promptDocument = async () => {
    start.resolve();
    return finish.promise;
  };
  const slow = t.call(generateWorkbenchReportOp, daily);
  await start.promise;
  t.fake.promptDocument = async () => JSON.stringify(result);
  const { body: fast } = await t.call(generateWorkbenchReportOp, daily);
  finish.resolve(JSON.stringify({ ...result, content: '迟到的首份' }));
  expect((await slow).status).toBe(409);
  expect((await t.call(listWorkbenchReportsOp, {})).body.items).toEqual([fast]);
  const limitation = '未上线，请勿发群';
  const { body: edited } = await t.call(updateWorkbenchReportOp, {
    id: fast.id,
    updatedAt: fast.updatedAt,
    content: limitation,
  });
  const prompt = vi.fn(async (_input: Parameters<typeof t.fake.promptDocument>[0]) =>
    JSON.stringify({ ...result, content: limitation + '。' + content }),
  );
  t.fake.promptDocument = prompt;
  expect((await t.call(generateWorkbenchReportOp, daily)).body).toMatchObject({
    error: { code: ErrorCode.WorkbenchEditConflict },
  });
  expect(prompt).not.toHaveBeenCalled();
  const { body: saved } = await t.call(generateWorkbenchReportOp, {
    ...daily,
    reportId: edited.id,
    updatedAt: edited.updatedAt,
  });
  expect(prompt.mock.calls[0]?.[0].text).toContain(limitation);
  expect(saved).toMatchObject({ id: fast.id, content: limitation + '。' + content, manuallyEdited: true });
  expect(drafted).toEqual([fast.id, fast.id]);
});

it.each([daily, weekly])('3A · $kind 取证后补入的记录在下一时点依然有效，重启后不重复整理', async (period) => {
  const { t, clock, drafted } = await setup();
  const cfg = {
    enabled: true,
    weekdays: [5],
    time: '18:30',
    templateId: period.kind === 'daily' ? BUILTIN_DAILY_STANDARD_TEMPLATE_ID : BUILTIN_WEEKLY_TECH_TEMPLATE_ID,
  };
  expect(
    (
      await t.call(
        updateSettingsOp,
        period.kind === 'daily' ? { 'workbench.scheduleDaily': cfg } : { 'workbench.scheduleWeekly': cfg },
      )
    ).status,
  ).toBe(200);
  const started = clock.now();
  const start = Promise.withResolvers<string>();
  const finish = Promise.withResolvers<string>();
  t.fake.promptDocument = async ({ text }) => {
    start.resolve(text);
    return finish.promise;
  };
  const request = t.call(generateWorkbenchReportOp, period);
  const firstInput = await start.promise;
  clock.advance(20_000);
  const extra = '已通知联调负责人';
  await t.call(appendWorkbenchJournalOp, { date, content: extra });
  clock.advance(20_000);
  finish.resolve(JSON.stringify(result));
  const { body: first } = await request;
  expect(firstInput).not.toContain(extra);
  expect(first).toMatchObject({ evidenceAt: started, manuallyEdited: false });
  const day = (await t.call(getWorkbenchDayOp, { date })).body;
  expect(day.reportsWithNewEvidence).toEqual([first.id]);
  const scheduled = vi.fn(async (_input: Parameters<typeof t.fake.promptDocument>[0]) =>
    JSON.stringify({ ...result, content: extra }),
  );
  t.fake.promptDocument = scheduled;
  // 逐次完成 18:29 的时钟校准及 18:30 的实际到点检查。
  clock.advance(20_000);
  await t.app.services.workbench.settled();
  clock.advance(60_000);
  await t.app.services.workbench.settled();
  expect(scheduled).toHaveBeenCalledTimes(1);
  expect(scheduled.mock.calls[0]?.[0].text).toContain(extra);
  const items = (await t.call(listWorkbenchReportsOp, {})).body.items;
  expect(items).toMatchObject([
    { id: first.id, content: extra, evidenceAt: clock.now(), trigger: WorkbenchReportTrigger.Schedule },
  ]);
  expect(drafted).toEqual([first.id, first.id]);
  await t.close();
  app = undefined;
  const restarted = await createTestApp({ dataDir: t.dataDir, clock, timeZone: 'UTC' });
  app = restarted;
  restarted.fake.promptDocument = scheduled;
  clock.advance(10_000);
  await restarted.app.services.workbench.settled();
  expect(scheduled).toHaveBeenCalledTimes(1);
  expect((await restarted.call(listWorkbenchReportsOp, {})).body.items).toEqual(items);
});

it('01 · 定时整理在途时同周期出现另一份手稿，不再有唯一目标', async () => {
  const { t, clock, drafted } = await setup();
  const first = (await t.call(generateWorkbenchReportOp, daily)).body;
  await t.call(updateSettingsOp, {
    'workbench.scheduleDaily': {
      enabled: true,
      weekdays: [5],
      time: '18:30',
      templateId: BUILTIN_DAILY_STANDARD_TEMPLATE_ID,
    },
  });
  clock.advance(60_000);
  await t.app.services.workbench.settled();
  await t.call(appendWorkbenchJournalOp, { date, content: '通知开发' });
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<string>();
  t.fake.promptDocument = async () => {
    started.resolve();
    return release.promise;
  };
  clock.advance(60_000);
  await started.promise;
  const { body: second } = await t.call(saveWorkbenchReportDraftOp, {
    ...daily,
    title: '专项跟进',
    content: '保留独立结论',
    templateId: BUILTIN_DAILY_STANDARD_TEMPLATE_ID,
  });
  release.resolve(JSON.stringify({ ...result, content: '迟到的定时输出' }));
  await t.app.services.workbench.settled();
  expect((await t.call(getWorkbenchReportOp, { id: first.id })).body).toEqual(first);
  expect((await t.call(getWorkbenchReportOp, { id: second.id })).body).toEqual(second);
  expect(drafted).toEqual([first.id, second.id]);
  const conflict = await t.call(generateWorkbenchReportOp, daily);
  expect(conflict.body).toMatchObject({
    error: {
      code: ErrorCode.WorkbenchReportAmbiguous,
      details: { reportIds: expect.arrayContaining([first.id, second.id]) },
    },
  });
});

it('3A · 同毫秒已读的连续追加不算新进展，取证后同毫秒新建的待办仍能识别', async () => {
  const { t } = await setup();
  await t.call(appendWorkbenchJournalOp, { date, content: '补充现场情况' });
  const first = (await t.call(generateWorkbenchReportOp, daily)).body;
  const day = async () => (await t.call(getWorkbenchDayOp, { date })).body;
  expect((await day()).reportsWithNewEvidence).toEqual([]);
  const start = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<string>();
  t.fake.promptDocument = async () => {
    start.resolve();
    return finish.promise;
  };
  const request = t.call(generateWorkbenchReportOp, { ...daily, reportId: first.id, updatedAt: first.updatedAt });
  await start.promise;
  const { body: added } = await t.call(upsertWorkbenchTodoOp, { date, title: '核实同毫秒的新进展' });
  finish.resolve(JSON.stringify(result));
  const { body: updated } = await request;
  expect(added.updatedAt).toBeGreaterThan(updated.evidenceAt ?? 0);
  expect((await day()).reportsWithNewEvidence).toEqual([first.id]);
});

it('3A · 提示和定时取证均不把已排除待办的标题变化算作进展', async () => {
  const { t, clock } = await setup();
  const { body: todo } = await t.call(upsertWorkbenchTodoOp, { date, status: 'done', title: '隐藏内容' });
  await t.call(saveWorkbenchJournalOp, { date, activity: { key: 'todo:' + todo.id, excluded: true } });
  clock.advance(10);
  for (const period of [daily, weekly]) expect((await t.call(generateWorkbenchReportOp, period)).status).toBe(200);
  clock.advance(200);
  expect((await t.call(upsertWorkbenchTodoOp, { id: todo.id, title: '隐藏内容更新' })).status).toBe(200);
  expect((await t.call(getWorkbenchDayOp, { date })).body).toMatchObject({
    reportsWithNewEvidence: [],
  });
});

it('05 · 只选没有活动的项目时不能用跨项目工作志单独成稿', async () => {
  const { t, drafted } = await setup();
  const { project } = await addProject(t);
  const prompt = vi.fn(async () => JSON.stringify(result));
  t.fake.promptDocument = prompt;
  const scoped = { ...daily, projectIds: [project.id] };
  expect((await t.call(generateWorkbenchReportOp, scoped)).body).toMatchObject({
    error: { code: ErrorCode.WorkbenchReportEmpty },
  });
  expect(prompt).not.toHaveBeenCalled();
  expect(drafted).toEqual([]);
});

it('05 · 真实的单轮整理信号在 90 秒截止时中止，迟到内容无人写入', async () => {
  const { t, drafted, clock } = await setup();
  const started = Promise.withResolvers<AbortSignal>();
  const reply = Promise.withResolvers<string>();
  t.fake.promptDocument = ({ signal }) => {
    if (!signal) throw new Error('Missing document cancellation signal');
    started.resolve(signal);
    return reply.promise;
  };
  const request = t.call(generateWorkbenchReportOp, daily);
  const signal = await started.promise;
  clock.advance(89_999);
  expect(signal.aborted).toBe(false);
  clock.advance(1);
  const aborted = signal.aborted;
  reply.resolve(JSON.stringify(result));
  const response = await request;
  expect(aborted).toBe(true);
  expect(response).toMatchObject({ status: 504, body: { error: { code: ErrorCode.WorkbenchReportTimeout } } });
  expect((await t.call(listWorkbenchReportsOp, {})).body.items).toEqual([]);
  expect(drafted).toEqual([]);
});

it('3A · 作者日期更早的提交按实际提交时间发现，定时归纳后不再重复', async () => {
  const { t, clock } = await setup();
  const { repo } = await addProject(t);
  const identity = { name: 'Review', email: 'review@example.com' };
  await t.call(updateSettingsOp, { 'git.commitIdentity': identity });
  const commit = (subject: string, amend = false) =>
    runGit(
      [
        '-c',
        'user.name=Review',
        '-c',
        `user.email=${identity.email}`,
        'commit',
        '--allow-empty',
        ...(amend ? ['--amend'] : []),
        '-m',
        subject,
      ],
      {
        cwd: repo.path,
        env: {
          ...process.env,
          GIT_AUTHOR_DATE: `${date}T12:00:00Z`,
          GIT_COMMITTER_DATE: new Date(clock.now()).toISOString(),
        },
      },
    );
  await commit('初次核对');
  const { body: first } = await t.call(generateWorkbenchReportOp, daily);
  clock.advance(20_000);
  await commit('修正联调结果 R90', true);
  const prompt = vi.fn(async (_input: Parameters<typeof t.fake.promptDocument>[0]) => JSON.stringify(result));
  t.fake.promptDocument = prompt;
  await t.app.services.workbench.generateScheduledReport(daily);
  expect(prompt).toHaveBeenCalledTimes(1);
  expect(prompt.mock.calls[0]?.[0].text).toContain('修正联调结果 R90');
  expect((await t.call(getWorkbenchReportOp, { id: first.id })).body.evidenceAt).toBe(clock.now());
  await t.app.services.workbench.generateScheduledReport(daily);
  expect(prompt).toHaveBeenCalledTimes(1);
});

it('01 · 报告列表在截取条数之前按类型和两个周期边界精确选稿', async () => {
  const { t } = await setup();
  const save = async (periodStart: string, periodEnd: string, title: string) =>
    (
      await t.call(saveWorkbenchReportDraftOp, {
        kind: 'custom',
        periodStart,
        periodEnd,
        title,
        content,
      })
    ).body;
  const start = '2026-12-20';
  const exact = await save(start, date, '本期需核实');
  await save(start, '2026-12-28', '同一天开始');
  await save('2026-12-23', date, '同一天结束');
  const filter = { kind: 'custom', periodStart: start, periodEnd: date, limit: 1 } as const;
  const listed = await t.call(listWorkbenchReportsOp, filter);
  expect(listed.status).toBe(200);
  expect(listed.body.items).toEqual([exact]);
});

it('3A · 活动读取期间完成待办，时间线和待办列表应显示同一进度', async () => {
  const { t } = await setup();
  const { project } = await addProject(t);
  const bench = t.app.services.workbench;
  const original = bench.upsertTodo({ date, projectId: project.id, title: '核对部署' });
  const reading = bench.getDay(date);
  const done = bench.upsertTodo({ id: original.id, status: 'done' });
  const [before, after] = await Promise.all([reading, bench.getDay(date)]);
  const key = `todo:${original.id}`;
  expect(before.todos).toEqual([original]);
  expect(before.activity.items.some((item) => item.key === key)).toBe(false);
  expect(after.todos).toEqual([done]);
  expect(after.activity.items.some((item) => item.key === key)).toBe(true);
});
