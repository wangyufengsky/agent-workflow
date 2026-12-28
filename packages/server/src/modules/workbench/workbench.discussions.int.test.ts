import {
  AssistantToolName,
  createConversationOp,
  generateWorkbenchReportOp,
  getWorkbenchActivityOp,
  getWorkbenchDayOp,
  getWorkbenchReportOp,
  listDelegationsOp,
  listWorkbenchTodosOp,
  ServerEventType,
  saveWorkbenchJournalOp,
  saveWorkbenchReportDraftOp,
  sendAssistantMessageOp,
  updateConversationOp,
  updateSettingsOp,
  upsertWorkbenchTodoOp,
  WorkbenchReportTrigger,
  workbenchReportSchema,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { runAssistantTurn } from '../../../test/helpers/assistant-tools.ts';
import { createFakeClock } from '../../../test/helpers/clock.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

const date = '2026-12-25';
const daily = { kind: 'daily', periodStart: date, periodEnd: date } as const;
let t: TestApp;
let clock: ReturnType<typeof createFakeClock>;
beforeEach(async () => {
  clock = createFakeClock(Date.parse('2026-12-24T16:01:00Z'));
  t = await createTestApp({ clock, timeZone: 'Asia/Shanghai' });
});
afterEach(async () => t.close());

function capture(evidenceKeys: string[]) {
  const requests: string[] = [];
  t.fake.promptDocument = async ({ text }) => {
    requests.push(text);
    return JSON.stringify({
      title: '退款核查日报',
      content: '已核实退款规则，仍需联调。',
      evidenceKeys,
      tomorrowSuggestions: [],
    });
  };
  return requests;
}

it('三项待办全部勾完后按最新状态更新同一日报，模型省略空计划也保留完整依据', async () => {
  const todos = [];
  for (const title of ['整理接口清单', '补充设计文档', '发送联调通知']) {
    todos.push((await t.call(upsertWorkbenchTodoOp, { date, title })).body);
  }
  const title = '联调准备日报';
  const evidenceKeys = todos.map((todo) => `todo:${todo.id}`);
  const tomorrowSuggestions = todos.map((todo) => ({ todoId: todo.id, text: todo.title }));
  t.fake.promptDocument = async () =>
    JSON.stringify({ title, content: '三项均未完成', evidenceKeys, tomorrowSuggestions });
  const first = await t.call(generateWorkbenchReportOp, daily);
  expect(first.status).toBe(200);
  for (const { id } of todos) expect((await t.call(upsertWorkbenchTodoOp, { id, status: 'done' })).status).toBe(200);
  const content = '三项准备工作均已完成';
  let input = '';
  t.fake.promptDocument = async ({ text }) => {
    input = text;
    return JSON.stringify({ title, content, evidenceKeys });
  };
  const second = await t.call(generateWorkbenchReportOp, {
    ...daily,
    reportId: first.body.id,
    updatedAt: first.body.updatedAt,
  });
  expect(second.status).toBe(200);
  expect(input).not.toContain('三项均未完成');
  expect(JSON.parse(input)).toMatchObject({
    activity: { items: [], countsByKind: { todo: 3 }, todoCounts: { total: 3, done: 3, remaining: 0 } },
    todos: Array(3).fill({ status: 'done' }),
  });
  expect(JSON.parse(input).current).toBeUndefined();
  const saved = (await t.call(getWorkbenchReportOp, { id: first.body.id })).body;
  expect(saved).toMatchObject({ content, tomorrowSuggestions: [] });
  expect(saved.evidence.map((item) => item.key)).toEqual(evidenceKeys);
});

it('同名待办按完整编号核对引用，只保留未完成计划，未知编号或夹杂错误消息时不覆盖原稿', async () => {
  const title = '核对接口';
  const done = (await t.call(upsertWorkbenchTodoOp, { date, title, status: 'done' })).body;
  const open = (await t.call(upsertWorkbenchTodoOp, { date, title })).body;
  const report = {
    title: '接口核对日报',
    content: '已核对一项，另一项明日继续',
    evidenceKeys: [done.id, open.id],
    tomorrowSuggestions: [done, open].map((todo) => ({ text: title, todoId: `todo:${todo.id}` })),
  };
  const fenced = ['```json', JSON.stringify(report), '```'].join('\n');
  t.fake.promptDocument = async () => fenced;
  const first = await t.call(generateWorkbenchReportOp, daily);
  expect(first.status).toBe(200);
  expect(first.body.tomorrowSuggestions).toEqual([{ text: title, todoId: open.id }]);
  expect(first.body.evidence.map((item) => item.key)).toEqual([`todo:${done.id}`, `todo:${open.id}`]);
  for (const invalid of [
    JSON.stringify({ ...report, evidenceKeys: [done.id.slice(0, 8)] }),
    JSON.stringify({ ...report, tomorrowSuggestions: [{ text: title, todoId: 'todo:unknown' }] }),
    JSON.stringify({ ...report, tomorrowSuggestions: '无' }),
    JSON.stringify({ ...report, tomorrowSuggestions: null }),
    `整理失败\n${fenced}`,
  ]) {
    t.fake.promptDocument = async () => invalid;
    expect((await t.call(generateWorkbenchReportOp, daily)).status).toBe(502);
    expect((await t.call(getWorkbenchReportOp, { id: first.body.id })).body).toEqual(first.body);
  }
});

it('主会话草稿连续两次手动整理，保留来源和限制，记录最新触发方式', async () => {
  const id = (await t.call(createConversationOp, {})).body.id;
  await t.call(updateSettingsOp, { 'assistant.alwaysAllow': [saveWorkbenchReportDraftOp.id] });
  await t.call(saveWorkbenchJournalOp, { date, content: '已联调', updatedAt: 0 });
  const report = {
    title: '联调日报',
    content: '已联调，未上线，请勿发群',
    evidenceKeys: [`journal:${date}`],
    tomorrowSuggestions: [],
  };
  const [, written] = await runAssistantTurn(
    t,
    id,
    script()
      .callDeferredTool('workbench_activity', { from: date, to: date, reportKind: daily.kind })
      .callDeferredTool('workbench_saveReportDraft', { ...daily, ...report }),
  );
  const draft = workbenchReportSchema.parse(written?.result);
  expect(draft).toMatchObject({ trigger: WorkbenchReportTrigger.Agent, manuallyEdited: false });
  const inputs: string[] = [];
  t.fake.promptDocument = async ({ text }) => {
    inputs.push(text);
    return JSON.stringify(report);
  };
  const first = await t.call(generateWorkbenchReportOp, daily);
  expect(first.status).toBe(200);
  const second = await t.call(generateWorkbenchReportOp, daily);
  expect(second.status).toBe(200);
  expect(inputs.map((text) => JSON.parse(text).current?.content)).toEqual([report.content, report.content]);
  expect(second.body).toMatchObject({
    id: draft.id,
    trigger: WorkbenchReportTrigger.Manual,
    sourceConversationId: id,
    manuallyEdited: false,
  });
});

it('一键日报用当天可见对话核对待办，隔日重整仍能找到原结论，原文不会复制进证据卡或活动列表', async () => {
  const id = (await t.call(createConversationOp, { title: '退款讨论' })).body.id;
  const todo = (await t.call(upsertWorkbenchTodoOp, { title: '退款联调', linkedConversationId: id })).body;
  await runAssistantTurn(
    t,
    id,
    script()
      .think('内部推理')
      .tool('read', {}, '工具输出')
      .text('核查结论：流水号去重，尚未联调。Bearer private-example'),
    { text: '核对退款规则 password=hidden-value' },
  );
  clock.advance(86_400_000);
  await runAssistantTurn(t, id, script().text('次日才完成联调'), { text: '次日问题' });

  const key = `chat:${id}`;
  const requests = capture([key, `todo:${todo.id}`]);
  const saved = await t.call(generateWorkbenchReportOp, daily);
  expect(saved.status).toBe(200);
  expect(requests).toHaveLength(1);
  expect(requests[0]).toContain('核对退款规则');
  expect(requests[0]).toContain('流水号去重，尚未联调');
  expect(requests[0]).toContain('退款联调');
  expect(JSON.parse(requests[0] ?? '')).toMatchObject({
    activity: { countsByKind: { chat: 1 }, todoCounts: { total: 1, done: 0, remaining: 1 } },
    todos: [{ id: todo.id, relatedKeys: [key] }],
  });
  expect(requests[0]).not.toMatch(/次日|内部推理|工具输出|private-example|hidden-value/);
  expect((await t.call(listWorkbenchTodosOp, { date })).body.items).toEqual([todo]);
  const report = (await t.call(getWorkbenchReportOp, { id: saved.body.id })).body;
  expect(report.evidence.map((item) => item.key)).toEqual([key, `todo:${todo.id}`]);
  const day = (await t.call(getWorkbenchDayOp, { date })).body;
  expect(day.activity.items.map((item) => item.key)).toContain(key);
  expect(JSON.stringify(day)).not.toContain('流水号去重');
});

it('子会话主动回传后只说已发送，日报仍能看到真正的交付，并遵守项目、排除项与归档范围', async () => {
  const { project } = await addProject(t);
  const parent = (await t.call(createConversationOp, { title: '核对接口' })).body.id;
  await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1 });
  const answer = '旧版使用原订单号和退款流水联合去重';
  t.fake.enqueue(
    script().callAppTool(AssistantToolName.SessionSpawn, {
      projectId: project.id,
      title: '核对旧版',
      goal: '核对幂等',
    }),
  );
  t.fake.enqueue(
    script()
      .callAppTool(AssistantToolName.SessionSend, { targetSessionId: parent, message: answer, expectReply: false })
      .text('已发送'),
  );
  t.fake.enqueue(script().text('主会话准备联调'));
  const done = waitForEvent(
    t.app.events,
    ServerEventType.AssistantUpdated,
    (c) => c.id === parent && !c.busy && c.usage.turns === 2,
  );
  await t.call(sendAssistantMessageOp, { id: parent, text: '核对退款', context: { page: 'home', params: {} } });
  await done;
  await t.fake.settled();
  const [job] = (await t.call(listDelegationsOp, { id: parent })).body.items;
  if (!job) throw new Error('Missing delegation');
  expect(job.result).toBe(answer);
  const childKey = `chat:${job.childId}`;
  const requests = capture([childKey]);
  expect((await t.call(generateWorkbenchReportOp, { ...daily, projectIds: [project.id] })).status).toBe(200);
  expect(requests[0]).toContain(answer);
  expect(requests[0]).not.toContain('主会话准备联调');
  expect(requests[0]).not.toContain(parent);
  expect((await t.call(generateWorkbenchReportOp, daily)).status).toBe(200);
  expect(JSON.parse(requests[1] ?? '').activity.items).toContainEqual(
    expect.objectContaining({
      key: childKey,
      parentKey: `chat:${parent}`,
      discussion: expect.objectContaining({ outcome: 'completed', delivered: answer }),
    }),
  );

  const other = capture([`chat:${parent}`]);
  await t.call(saveWorkbenchJournalOp, { date, activity: { key: childKey, excluded: true } });
  expect((await t.call(generateWorkbenchReportOp, daily)).status).toBe(200);
  expect(other[0]).toContain('主会话准备联调');
  expect(other[0]).not.toContain(answer);
  await t.call(saveWorkbenchJournalOp, { date, activity: { key: childKey, excluded: false } });
  expect((await t.call(updateConversationOp, { id: job.childId, archived: true })).status).toBe(200);
  expect((await t.call(generateWorkbenchReportOp, daily)).status).toBe(200);
  expect(other[1]).not.toContain(answer);
});

it('长讨论保留目标和末尾修订，定时整理、周报与工作台查询不附带问答原文', async () => {
  const id = (await t.call(createConversationOp, { title: '联调' })).body.id;
  const initial = '早间确定按订单号去重';
  const revision = '最终修订为流水号去重';
  await runAssistantTurn(t, id, script().text(`核对结果${'资料'.repeat(3000)}${revision}`), { text: initial });
  const requests = capture([`chat:${id}`]);
  await t.app.services.workbench.generateScheduledReport(daily);
  const weekly = { kind: 'weekly', periodStart: '2026-12-21', periodEnd: '2026-12-27' } as const;
  expect((await t.call(generateWorkbenchReportOp, weekly)).status).toBe(200);
  expect(requests).toHaveLength(2);
  const lookup = await t.call(getWorkbenchActivityOp, { from: date, to: date, reportKind: 'daily' });
  expect(lookup.status).toBe(200);
  for (const source of [...requests, JSON.stringify(lookup.body)]) {
    expect(source).not.toContain(initial);
    expect(source).not.toContain(revision);
  }
  expect((await t.call(generateWorkbenchReportOp, daily)).status).toBe(200);
  expect(requests[2]).toContain(initial);
  expect(requests[2]).toContain(revision);
  expect(requests[2]).not.toContain('资料'.repeat(2500));
  expect(JSON.parse(requests[2] ?? '')).toMatchObject({
    activity: { items: [{ discussion: { truncated: true } }] },
  });
});
