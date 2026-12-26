import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  appendWorkbenchJournalOp,
  arrangeWorkbenchTomorrowOp,
  carryOverWorkbenchTodosOp,
  createConversationOp,
  deleteWorkbenchTodoOp,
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
  updateWorkbenchReportOp,
  upsertWorkbenchTodoOp,
  type WorkbenchReportDTO,
  WorkbenchTodoStatus,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { createFakeClock } from '../../../test/helpers/clock.ts';
import { addProject, createTask } from '../../../test/helpers/tasks.ts';
import { DATABASE_FILE } from '../../core/db/database.ts';

const date = '2026-12-31';
const tomorrow = '2027-01-01';
const later = '2027-01-02';
const daily = { kind: 'daily', periodStart: date, periodEnd: date } as const;
const draft = { ...daily, title: '退款日报', content: '仍在核对，请勿发群' };
const text = '核查退款';
let t: TestApp;
let clock: ReturnType<typeof createFakeClock>;
beforeEach(async () => {
  clock = createFakeClock(Date.parse(date + 'T20:00:00Z'));
  t = await createTestApp({ clock, timeZone: 'UTC' });
});
afterEach(() => t.close());

const read = async (id: string) => (await t.call(getWorkbenchReportOp, { id })).body;
const todos = async () => (await t.call(listWorkbenchTodosOp, {})).body.items;
const arrange = async ({ id, updatedAt }: WorkbenchReportDTO, positions: number[]) =>
  (await t.call(arrangeWorkbenchTomorrowOp, { id, updatedAt, positions })).raw;

it('4A · 旧字符串按原文读取，不重写 JSON，不因查看或定稿创建待办，明确选中后才写回真实 ID', async () => {
  const { body: report } = await t.call(saveWorkbenchReportDraftOp, draft);
  const raw = '[ "  复核  ", "再次核对" ]';
  using db = new DatabaseSync(join(t.dataDir, DATABASE_FILE));
  db.prepare('UPDATE workbench_reports SET tomorrow_suggestions_json = ? WHERE id = ?').run(raw, report.id);
  const legacy = await read(report.id);
  expect(legacy.tomorrowSuggestions).toEqual([{ text: '  复核  ' }, { text: '再次核对' }]);
  const { body: finalized } = await t.call(finalizeWorkbenchReportOp, { id: legacy.id, updatedAt: legacy.updatedAt });
  expect(await todos()).toEqual([]);
  const stored = () =>
    db.prepare('SELECT tomorrow_suggestions_json AS raw FROM workbench_reports WHERE id=?').get(report.id)?.raw;
  expect(stored()).toBe(raw);
  const selected = await arrange(finalized, [1]);
  expect(selected.statusCode).toBe(200);
  const items = await todos();
  expect(items).toMatchObject([{ title: '再次核对', date: tomorrow }]);
  const linked = await read(report.id);
  expect(linked).toEqual({
    ...finalized,
    updatedAt: expect.any(Number),
    tomorrowSuggestions: [{ text: '  复核  ' }, { text: '再次核对', todoId: items[0]?.id }],
  });
  expect(linked.updatedAt).toBeGreaterThan(finalized.updatedAt);
  expect(stored()).toBe(JSON.stringify(linked.tomorrowSuggestions));
});

it('4A · 旧版可从 400 字的待办标题生成建议，也能读取并一次安排超过 20 条的旧模型结果', async () => {
  const { body: report } = await t.call(saveWorkbenchReportDraftOp, draft);
  const titles = ['核'.repeat(301), '验'.repeat(400), ...Array.from({ length: 19 }, (_, i) => text + i)];
  const raw = JSON.stringify(titles);
  using db = new DatabaseSync(join(t.dataDir, DATABASE_FILE));
  db.prepare('UPDATE workbench_reports SET tomorrow_suggestions_json=? WHERE id=?').run(raw, report.id);
  const legacy = await read(report.id);
  expect(legacy.tomorrowSuggestions).toEqual(titles.map((title) => ({ text: title })));
  expect((await t.call(getWorkbenchDayOp, { date })).body.latestDailyReport).toEqual(legacy);
  expect((await t.call(listWorkbenchReportsOp, {})).body.items).toEqual([legacy]);
  expect(
    db.prepare('SELECT tomorrow_suggestions_json AS raw FROM workbench_reports WHERE id=?').get(report.id)?.raw,
  ).toBe(raw);
  expect(await todos()).toEqual([]);
  const selected = titles.map((_, i) => i);
  expect((await arrange(legacy, selected)).statusCode).toBe(200);
  const items = await todos();
  expect(items).toHaveLength(titles.length);
  const linked = await read(report.id);
  expect(linked.tomorrowSuggestions).toEqual(
    titles.map((title) => ({ text: title, todoId: items.find((item) => item.title === title)?.id })),
  );
  expect((await arrange(linked, selected)).statusCode).toBe(200);
  expect(await todos()).toEqual(items);
});

it('4A · 超过待办标题上限的旧建议保留全文，选中时说明失败，不截断也不写入其余项', async () => {
  const { body: report } = await t.call(saveWorkbenchReportDraftOp, draft);
  const titles = [text, '复'.repeat(401)];
  using db = new DatabaseSync(join(t.dataDir, DATABASE_FILE));
  db.prepare('UPDATE workbench_reports SET tomorrow_suggestions_json=? WHERE id=?').run(
    JSON.stringify(titles),
    report.id,
  );
  const legacy = await read(report.id);
  expect(legacy.tomorrowSuggestions).toEqual(titles.map((title) => ({ text: title })));
  expect((await arrange(legacy, [0, 1])).statusCode).toBe(400);
  expect(await todos()).toEqual([]);
  expect(await read(report.id)).toEqual(legacy);
  expect((await arrange(legacy, [0])).statusCode).toBe(200);
  expect((await read(report.id)).tomorrowSuggestions[1]).toEqual({ text: titles[1] });
  expect(await todos()).toMatchObject([{ title: text }]);
});

it('08 · 新提交的建议保持数量和长度上限', async () => {
  for (const tomorrowSuggestions of [[{ text: '新'.repeat(301) }], Array.from({ length: 21 }, () => ({ text }))])
    expect((await t.call(saveWorkbenchReportDraftOp, { ...draft, tomorrowSuggestions })).status).toBe(400);
  expect((await t.call(listWorkbenchReportsOp, {})).body.items).toEqual([]);
});

it('4A · 非法历史值报错，不能过滤掉失败的项导致位置错位', async () => {
  const { body: report } = await t.call(saveWorkbenchReportDraftOp, draft);
  using db = new DatabaseSync(join(t.dataDir, DATABASE_FILE));
  db.prepare('UPDATE workbench_reports SET tomorrow_suggestions_json = ? WHERE id = ?').run(
    '["一",42,"三"]',
    report.id,
  );
  const result = await t.call(getWorkbenchReportOp, { id: report.id });
  expect(result.status).toBe(500);
});

it('08 · 新输入不再接收裸字符串，不能把同名标题当成 ID', async () => {
  const response = await t.request({
    method: 'POST',
    url: '/workbench/reports/draft',
    payload: { ...draft, tomorrowSuggestions: [text] },
  });
  expect(response.statusCode).toBe(400);
});

it('08 · 只顺延选中的真实 ID，保留会话、任务和项目。重排时带回已移出周期的记录，次日继续沿用原 ID', async () => {
  const { project } = await addProject(t);
  const other = await addProject(t);
  const task = await createTask(t, { projectId: project.id, workflow: 'bugfix', start: false });
  const conversation = await t.call(createConversationOp, { projectId: project.id });
  const { body: original } = await t.call(upsertWorkbenchTodoOp, {
    date,
    title: text,
    projectId: project.id,
    linkedTaskId: task.id,
    linkedConversationId: conversation.body.id,
    note: '核实 3 笔差额',
    status: WorkbenchTodoStatus.Doing,
  });
  const { body: same } = await t.call(upsertWorkbenchTodoOp, { date, title: text, projectId: other.project.id });
  await t.call(appendWorkbenchJournalOp, { date, content: draft.content });
  const result = {
    title: draft.title,
    content: draft.content,
    evidenceKeys: ['journal:' + date, 'todo:' + original.id],
    tomorrowSuggestions: [
      { text, todoId: original.id },
      { text, todoId: same.id },
      { text: '写验收用例' },
      { text: '暂不安排' },
    ],
  };
  t.fake.promptDocument = async () => JSON.stringify(result);
  const response = await t.call(generateWorkbenchReportOp, daily);
  expect(response.status).toBe(200);
  const before = response.body;
  expect(before.tomorrowSuggestions).toEqual(result.tomorrowSuggestions);
  expect(await todos()).toHaveLength(2);
  const selected = await arrange(before, [0, 2]);
  expect(selected.statusCode).toBe(200);
  const fresh = await read(before.id);
  const id = fresh.tomorrowSuggestions[2]?.todoId;
  expect(id).toBeTruthy();
  expect(fresh).toEqual({
    ...before,
    updatedAt: expect.any(Number),
    tomorrowSuggestions: [
      { text, todoId: original.id },
      { text, todoId: same.id },
      { text: '写验收用例', todoId: id },
      { text: '暂不安排' },
    ],
  });
  const moved = await todos();
  expect(moved).toHaveLength(3);
  expect(moved).toContainEqual(same);
  expect(moved).toContainEqual({
    ...original,
    date: tomorrow,
    status: WorkbenchTodoStatus.Todo,
    sourceLabel: '昨日顺延',
    updatedAt: expect.any(Number),
  });
  expect(moved).toContainEqual(expect.objectContaining({ id, date: tomorrow, title: '写验收用例' }));
  expect((await arrange(before, [0, 2])).statusCode).toBe(409);
  expect((await arrange(fresh, [0, 2])).statusCode).toBe(200);
  expect(await todos()).toEqual(moved);
  expect(await read(before.id)).toEqual(fresh);
  const keys = original.id + ',' + id;
  expect((await t.call(listWorkbenchTodosOp, { ids: keys })).body.items).toEqual(
    moved.filter((item) => item.id !== same.id),
  );
  let collected = '';
  const reordered = [...fresh.tomorrowSuggestions].reverse();
  t.fake.promptDocument = async (input) => {
    collected = input.text;
    return JSON.stringify({ ...result, tomorrowSuggestions: reordered });
  };
  const regen = await t.call(generateWorkbenchReportOp, { ...daily, reportId: fresh.id, updatedAt: fresh.updatedAt });
  expect(regen.status).toBe(200);
  expect(JSON.parse(collected).todos).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: original.id, date: tomorrow }),
      expect.objectContaining({ id, date: tomorrow }),
    ]),
  );
  expect(regen.body.tomorrowSuggestions).toEqual(reordered);
  if (!id) throw new Error('New todo has no ID');
  await t.call(carryOverWorkbenchTodosOp, { ids: [original.id, id], targetDate: later });
  const after = await todos();
  expect((await arrange(regen.body, [1, 3])).statusCode).toBe(200);
  expect(await todos()).toEqual(after);
  expect(
    after
      .filter((item) => item.date === later)
      .map((item) => item.id)
      .sort(),
  ).toEqual([original.id, id].sort());
});

it('4A · 过期的位置和删除的原事项均不能留下新待办、已顺延记录或更新事件', async () => {
  const { body: original } = await t.call(upsertWorkbenchTodoOp, { date, title: text });
  const { body: removed } = await t.call(upsertWorkbenchTodoOp, { date, title: '待删除' });
  const initial = await t.call(saveWorkbenchReportDraftOp, {
    ...draft,
    tomorrowSuggestions: [{ text: '新事项' }, { text, todoId: original.id }, { text: '待删除', todoId: removed.id }],
  });
  expect(initial.status).toBe(200);
  const before = initial.body;
  const current = (
    await t.call(updateWorkbenchReportOp, { id: before.id, updatedAt: before.updatedAt, content: '已修改' })
  ).body;
  await t.call(deleteWorkbenchTodoOp, { id: removed.id });
  const events: string[] = [];
  t.app.events.subscribe((event) => {
    if (event.type === ServerEventType.WorkbenchUpdated) events.push(event.data.scope);
  });
  const stale = await arrange(before, [0]);
  expect(stale.statusCode).toBe(409);
  expect(stale.json()).toMatchObject({
    error: { code: ErrorCode.WorkbenchEditConflict, details: { report: current } },
  });
  for (const positions of [[], [1, 20], [-1], [0, 1.5]]) {
    expect((await arrange(current, positions)).statusCode).toBe(400);
  }
  const missing = await arrange(current, [0, 1, 2]);
  expect(missing.statusCode).toBe(404);
  expect(missing.json()).toMatchObject({ error: { code: ErrorCode.WorkbenchTodoNotFound } });
  expect(await todos()).toEqual([original]);
  expect(await read(current.id)).toEqual(current);
  expect(events).toEqual([]);
});

it('08 · 重复位置只采纳一次。已完成、同日和已移到更晚的待办不动，新建议写回失败时整批回滚', async () => {
  const linked = [];
  for (const title of ['确认', '已安排', '延期', '待顺延'])
    linked.push((await t.call(upsertWorkbenchTodoOp, { date, title })).body);
  const { body: report } = await t.call(saveWorkbenchReportDraftOp, {
    ...draft,
    tomorrowSuggestions: [{ text }, ...linked.map((item) => ({ text: item.title, todoId: item.id }))],
  });
  await t.call(upsertWorkbenchTodoOp, { id: linked[0]?.id, status: WorkbenchTodoStatus.Done });
  await t.call(upsertWorkbenchTodoOp, { id: linked[1]?.id, date: tomorrow });
  await t.call(upsertWorkbenchTodoOp, { id: linked[2]?.id, date: later });
  const before = await todos();
  const events: string[] = [];
  t.app.events.subscribe((event) => {
    if (event.type === ServerEventType.WorkbenchUpdated) events.push(event.data.scope);
  });
  using db = new DatabaseSync(join(t.dataDir, DATABASE_FILE));
  db.exec(
    "CREATE TRIGGER stop_link BEFORE UPDATE OF tomorrow_suggestions_json ON workbench_reports BEGIN SELECT RAISE(ABORT, 'stop link'); END",
  );
  const failed = await arrange(report, [0, 4]);
  expect(failed.statusCode).toBe(500);
  expect(await todos()).toEqual(before);
  expect(await read(report.id)).toEqual(report);
  expect(events).toEqual([]);
  db.exec('DROP TRIGGER stop_link');
  const ok = await arrange(report, [0, 0, 1, 2, 3]);
  expect(ok.statusCode).toBe(200);
  const actual = await todos();
  expect(actual).toHaveLength(5);
  for (const item of before) expect(actual).toContainEqual(item);
  expect(actual.filter((item) => item.title === text)).toMatchObject([{ date: tomorrow }]);
});

it('08 · 模型不能引用日期外、已排除或未知的待办，手工输入也要核对范围', async () => {
  const { body: other } = await t.call(upsertWorkbenchTodoOp, { date: later, title: text });
  const { body: hidden } = await t.call(upsertWorkbenchTodoOp, { date, title: text });
  await t.call(appendWorkbenchJournalOp, { date, content: draft.content });
  await t.call(saveWorkbenchJournalOp, { date, activity: { key: 'todo:' + hidden.id, excluded: true } });
  for (const todoId of [other.id, hidden.id, 'missing']) {
    const tomorrowSuggestions = [{ text, todoId }];
    t.fake.promptDocument = async () =>
      JSON.stringify({
        title: draft.title,
        content: draft.content,
        evidenceKeys: ['journal:' + date],
        tomorrowSuggestions,
      });
    const response = await t.call(generateWorkbenchReportOp, daily);
    expect(response.status).toBe(502);
    expect(response.body).toMatchObject({ error: { code: ErrorCode.WorkbenchReportInvalid } });
    expect((await t.call(saveWorkbenchReportDraftOp, { ...draft, tomorrowSuggestions })).status).toBe(400);
  }
  const { body: report } = await t.call(saveWorkbenchReportDraftOp, draft);
  expect(
    (
      await t.call(updateWorkbenchReportOp, {
        id: report.id,
        updatedAt: report.updatedAt,
        tomorrowSuggestions: [{ text, todoId: other.id }],
      })
    ).status,
  ).toBe(400);
  expect(await read(report.id)).toEqual(report);
});

it('4A · 非法历史数组不能先完成安排再报告契约错误', async () => {
  const { body: report } = await t.call(saveWorkbenchReportDraftOp, draft);
  const raw = JSON.stringify([text, { text, todoId: false }]);
  using db = new DatabaseSync(join(t.dataDir, DATABASE_FILE));
  db.prepare('UPDATE workbench_reports SET tomorrow_suggestions_json=? WHERE id=?').run(raw, report.id);
  const events: string[] = [];
  t.app.events.subscribe((event) => {
    if (event.type === ServerEventType.WorkbenchUpdated) events.push(event.data.scope);
  });
  expect((await arrange(report, [0])).statusCode).toBe(500);
  expect(await todos()).toEqual([]);
  expect(events).toEqual([]);
  expect(
    db.prepare('SELECT tomorrow_suggestions_json AS raw FROM workbench_reports WHERE id=?').get(report.id)?.raw,
  ).toBe(raw);
});

it.each([0, 1000])('08 · 无取证时间的原稿，相隔 %i 毫秒新增的进展在安排和重启后仍有提示', async (step) => {
  const { body: before } = await t.call(saveWorkbenchReportDraftOp, { ...draft, tomorrowSuggestions: [{ text }] });
  const changed = async () => (await t.call(getWorkbenchDayOp, { date })).body.reportsWithNewEvidence;
  expect(await changed()).toEqual([]);
  clock.advance(step);
  await t.call(appendWorkbenchJournalOp, { date, content: '第二次联调仍失败' });
  clock.advance(step);
  expect(await changed()).toEqual([before.id]);
  expect((await arrange(before, [0])).statusCode).toBe(200);
  expect(await read(before.id)).toMatchObject({ evidenceAt: null, manuallyEdited: true });
  expect(await changed()).toEqual([before.id]);
  const { dataDir } = t;
  await t.close();
  t = await createTestApp({ dataDir, clock, timeZone: 'UTC' });
  expect(await changed()).toEqual([before.id]);
});
