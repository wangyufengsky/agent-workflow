import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  BUILTIN_DAILY_STANDARD_TEMPLATE_ID,
  cancelAssistantCallOp,
  confirmAssistantCallOp,
  createConversationOp,
  ErrorCode,
  getWorkbenchReportOp,
  listWorkbenchReportsOp,
  listWorkbenchTodosOp,
  OPENCODE_DOCUMENT_AGENT,
  OperationRisk,
  PermissionMode,
  saveWorkbenchJournalOp,
  saveWorkbenchReportDraftOp,
  setConversationPermissionModeOp,
  updateSettingsOp,
  updateWorkbenchReportOp,
  upsertWorkbenchTodoOp,
  WorkbenchReportKind,
  WorkbenchReportTrigger,
  WorkbenchTemplateKind,
  workbenchReportSchema,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import {
  describeTool,
  pendingApprovals,
  runAssistantTurn,
  runDeferredTool,
} from '../../../test/helpers/assistant-tools.ts';
import { addProject } from '../../../test/helpers/tasks.ts';
import { DATABASE_FILE } from '../../core/db/database.ts';

const date = '2026-03-12';
const reportKind = WorkbenchTemplateKind.Daily;
const activity = 'workbench_activity';
const save = 'workbench_saveReportDraft';
const period = { from: date, to: date, reportKind };
const journal = '退款联调失败';
const limitation = '未上线，请勿发群';
const input = {
  kind: WorkbenchReportKind.Daily,
  periodStart: date,
  periodEnd: date,
  templateId: BUILTIN_DAILY_STANDARD_TEMPLATE_ID,
  title: '联调日报',
  content: journal,
  evidenceKeys: [`journal:${date}`],
};
let t: TestApp;
let id: string;
beforeEach(async () => {
  t = await createTestApp();
  id = (await t.call(createConversationOp, {})).body.id;
  expect((await t.call(saveWorkbenchJournalOp, { date, content: journal, updatedAt: 0 })).status).toBe(200);
});
afterEach(async () => {
  const documents = t.fake.sessions.filter((s) => s.agent === OPENCODE_DOCUMENT_AGENT);
  await t.close();
  expect(documents).toEqual([]);
});

const reports = async () => (await t.call(listWorkbenchReportsOp, {})).body.items;
const read = async (reportId: string) => (await t.call(getWorkbenchReportOp, { id: reportId })).body;
const draft = (reportId?: string, content = journal) =>
  runAssistantTurn(
    t,
    id,
    script()
      .callDeferredTool(activity, { ...period, reportId })
      .callDeferredTool(save, { ...input, id: reportId, content }),
  );
async function onlyApproval() {
  const cards = await pendingApprovals(t, id);
  expect(cards).toHaveLength(1);
  const [card] = cards;
  if (!card) throw new Error('Missing report confirmation');
  expect(card.operationId).toBe(saveWorkbenchReportDraftOp.id);
  return card;
}
async function permittedDraft() {
  await t.call(updateSettingsOp, { 'assistant.alwaysAllow': [saveWorkbenchReportDraftOp.id] });
  const [, written] = await draft();
  expect(written?.isError, JSON.stringify(written?.result)).toBe(false);
  return workbenchReportSchema.parse(written?.result);
}

it('按本轮实际日报取证，另查其他日期不换目标，唯一确认后保留真实来源和待办依据', async () => {
  const todo = (await t.call(upsertWorkbenchTodoOp, { date, title: '重测退款' })).body;
  const otherDate = '2026-03-13';
  await t.call(saveWorkbenchJournalOp, { date: otherDate, updatedAt: 0, content: '次日开发' });
  const evidenceKeys = [...input.evidenceKeys, `todo:${todo.id}`];
  await t.call(updateSettingsOp, { 'assistant.alwaysAllow': [upsertWorkbenchTodoOp.id] });
  const title = '重测退款的回调签名';
  const [, , facts, other, failed, proposed] = await runAssistantTurn(
    t,
    id,
    script()
      .callDeferredTool(activity, period)
      .callDeferredTool('workbench_upsertTodo', { id: todo.id, title })
      .callDeferredTool(activity, period)
      .callDeferredTool(activity, { reportKind, from: otherDate, to: otherDate })
      .callDeferredTool(activity, { ...period, reportId: 'missing' })
      .callDeferredTool(save, { ...input, evidenceKeys }),
  );
  expect(facts?.result).toMatchObject({
    report: {
      current: null,
      journals: [{ date, content: journal }],
      todos: [{ id: todo.id, title }],
      template: { id: input.templateId },
    },
  });
  expect(other?.isError).toBe(false);
  expect(failed?.isError).toBe(true);
  const card = await onlyApproval();
  expect(proposed?.result).toMatchObject({ status: 'needs_confirmation', confirmation_id: card.id });
  expect(await reports()).toEqual([]);
  // 取证后资料继续变化，重启后确认仍按卡片上本次取到的证据写入。
  await t.call(upsertWorkbenchTodoOp, { id: todo.id, title: '新补充，留到下次归纳' });
  const { dataDir, fake } = t;
  await t.close();
  t = await createTestApp({ dataDir, fake });
  const approved = (await t.call(confirmAssistantCallOp, { id: card.id })).body;
  expect(approved.result?.ok).toBe(true);
  const [saved] = await reports();
  expect(saved).toMatchObject({ content: journal, sourceConversationId: id, trigger: WorkbenchReportTrigger.Agent });
  expect(saved?.evidence).toMatchObject([
    { key: input.evidenceKeys[0], summary: journal },
    { key: evidenceKeys[1], ref: todo.id, title },
  ]);
  expect(await pendingApprovals(t, id)).toEqual([]);
});

it('不能跨回合借用依据、提交空或伪造引用，也不能自行传入来源、时间和确认结果', async () => {
  const { inputSchema, description } = await describeTool(t, id, save);
  // 单独发现此工具时也必须知道如何把手改稿交用户核对，不能再多问一次。
  expect(description).toMatch(/manuallyEdited.*confirmation.*before writing/i);
  expect(inputSchema.required).toContain('evidenceKeys');
  for (const key of [
    'trigger',
    'sourceConversationId',
    'evidenceAt',
    'manuallyEdited',
    'confirmed',
    'updatedAt',
    'evidence',
  ])
    expect(inputSchema.properties).not.toHaveProperty(key);
  await runDeferredTool(t, id, activity, period);
  const stale = await runDeferredTool(t, id, save, input);
  expect(stale).toMatchObject({ isError: true, body: { code: ErrorCode.ValidationFailed } });
  const calls = await runAssistantTurn(
    t,
    id,
    script()
      .callDeferredTool(activity, period)
      .callDeferredTool(save, { ...input, id: 'wrong-report' })
      .callDeferredTool(save, { ...input, evidenceKeys: [] })
      .callDeferredTool(save, { ...input, evidenceKeys: ['todo:missing'] })
      .callDeferredTool(save, {
        ...input,
        trigger: WorkbenchReportTrigger.Schedule,
        sourceConversationId: 'other',
        evidenceAt: 1,
        manuallyEdited: false,
        confirmed: true,
        updatedAt: 1,
      }),
  );
  expect(calls.slice(1)).toMatchObject([
    { isError: true, result: { code: ErrorCode.ValidationFailed } },
    { isError: true, result: { code: ErrorCode.ValidationFailed } },
    { isError: true, result: { code: ErrorCode.WorkbenchReportInvalid } },
    { isError: true, result: { code: ErrorCode.ValidationFailed } },
  ]);
  expect(await pendingApprovals(t, id)).toEqual([]);
  expect(await reports()).toEqual([]);
});

it('单项总是允许只直写普通稿，人工修订后必须经一张原确认卡，原稿内容和人工保护延续', async () => {
  const saved = await permittedDraft();
  expect(saved).toMatchObject({ sourceConversationId: id, manuallyEdited: false });
  const edited = (
    await t.call(updateWorkbenchReportOp, { id: saved.id, updatedAt: saved.updatedAt, content: limitation })
  ).body;
  const content = `${journal}，${limitation}`;
  const [facts] = await draft(saved.id, content);
  expect(facts?.result).toMatchObject({ report: { current: edited } });
  const card = await onlyApproval();
  expect(card.risk).toBe(OperationRisk.Critical);
  expect((await t.call(confirmAssistantCallOp, { id: card.id, alwaysAllow: true })).status).toBe(400);
  expect(await read(saved.id)).toEqual(edited);
  const result = (await t.call(confirmAssistantCallOp, { id: card.id })).body.result;
  expect(result).toMatchObject({
    ok: true,
    output: { id: saved.id, content, manuallyEdited: true, sourceConversationId: id },
  });
  expect(await reports()).toEqual([await read(saved.id)]);
  expect(await pendingApprovals(t, id)).toEqual([]);
});

it('全自动主会话覆盖人工稿仍需本次明确确认，取消不改原文、依据或时间', async () => {
  const saved = await permittedDraft();
  const edited = (
    await t.call(updateWorkbenchReportOp, { id: saved.id, updatedAt: saved.updatedAt, content: limitation })
  ).body;
  expect((await t.call(setConversationPermissionModeOp, { id, permissionMode: PermissionMode.Full })).status).toBe(200);
  await draft(saved.id);
  const card = await onlyApproval();
  expect((await t.call(cancelAssistantCallOp, { id: card.id })).status).toBe(200);
  expect(await read(saved.id)).toEqual(edited);
  expect(await pendingApprovals(t, id)).toEqual([]);
});

it('等待确认时被用户改过，先前取证的草稿不能写回', async () => {
  const saved = await permittedDraft();
  await t.call(updateSettingsOp, { 'assistant.alwaysAllow': [] });
  await draft(saved.id, '先前整理的结论');
  const card = await onlyApproval();
  const edited = (
    await t.call(updateWorkbenchReportOp, { id: saved.id, updatedAt: saved.updatedAt, content: limitation })
  ).body;
  expect((await t.call(confirmAssistantCallOp, { id: card.id })).body.result).toMatchObject({
    ok: false,
    error: { code: ErrorCode.WorkbenchEditConflict },
  });
  expect(await read(saved.id)).toEqual(edited);
});

it('旧待确认卡缺少受信取证上下文，不能按旧参数写入', async () => {
  await draft();
  const card = await onlyApproval();
  const db = new DatabaseSync(join(t.dataDir, DATABASE_FILE));
  try {
    const { evidenceKeys, ...legacy } = input;
    db.prepare('UPDATE assistant_confirmations SET input = ? WHERE id = ?').run(
      JSON.stringify({ ...legacy, trigger: WorkbenchReportTrigger.Manual, evidence: [] }),
      card.id,
    );
  } finally {
    db.close();
  }
  expect((await t.call(confirmAssistantCallOp, { id: card.id })).body.result).toMatchObject({
    ok: false,
    error: { code: ErrorCode.ValidationFailed },
  });
  expect(await reports()).toEqual([]);
});

it('同日同模板分别取证两份时省略目标 ID 不得以最后一份代写', async () => {
  const first = await permittedDraft();
  const second = (
    await t.call(saveWorkbenchReportDraftOp, {
      kind: reportKind,
      periodStart: date,
      periodEnd: date,
      templateId: input.templateId,
      title: '另一份',
      content: '仍在调查',
    })
  ).body;
  const calls = await runAssistantTurn(
    t,
    id,
    script()
      .callDeferredTool(activity, { ...period, reportId: first.id })
      .callDeferredTool(activity, { ...period, reportId: second.id })
      .callDeferredTool(save, { ...input, content: '没有选择应更新哪一份' }),
  );
  expect(calls[2]).toMatchObject({ isError: true, result: { code: ErrorCode.ValidationFailed } });
  expect(await pendingApprovals(t, id)).toEqual([]);
  expect(await read(first.id)).toEqual(first);
  expect(await read(second.id)).toEqual(second);
});

it('主会话调整正文时没有另提建议，仍保留原报告中已核对的建议', async () => {
  const { body: before } = await t.call(saveWorkbenchReportDraftOp, {
    ...input,
    evidenceKeys: undefined,
    tomorrowSuggestions: [{ text: '重测退款回调' }],
  });
  await draft(before.id, limitation);
  const approval = await onlyApproval();
  expect((await t.call(confirmAssistantCallOp, { id: approval.id })).body.result?.ok).toBe(true);
  expect(await read(before.id)).toMatchObject({
    content: limitation,
    tomorrowSuggestions: [{ text: '重测退款回调' }],
    evidence: [{ key: input.evidenceKeys[0] }],
  });
});

it('同一轮查过单项目与全部项目时，不用另一范围的时间和依据替写', async () => {
  const { project } = await addProject(t);
  const { body: todo } = await t.call(upsertWorkbenchTodoOp, { date, title: '业务验收', projectId: project.id });
  const evidenceKeys = [`todo:${todo.id}`];
  const scoped = { ...input, content: '项目验收', evidenceKeys };
  const [single, all, unscoped, accepted] = await runAssistantTurn(
    t,
    id,
    script()
      .callDeferredTool(activity, { ...period, projectIds: project.id })
      .callDeferredTool(activity, period)
      .callDeferredTool(save, scoped)
      .callDeferredTool(save, { ...scoped, projectIds: [project.id] }),
  );
  expect(single?.result).toMatchObject({
    report: { projectIds: [project.id], journals: [], todos: [{ id: todo.id }] },
  });
  expect(all?.result).toMatchObject({ report: { projectIds: [], journals: [{ date, content: journal }] } });
  expect(unscoped).toMatchObject({ isError: true, result: { code: ErrorCode.ValidationFailed } });
  expect(accepted?.isError).toBe(false);
  const approval = await onlyApproval();
  expect((await t.call(confirmAssistantCallOp, { id: approval.id })).body.result?.ok).toBe(true);
  expect(await reports()).toMatchObject([
    { evidenceAt: null, evidence: [{ projectId: project.id, ref: todo.id }], content: scoped.content },
  ]);
});

it('08 · 主会话明日计划只能引用所选项目返回的真实 ID，确认前后均不创建同名待办', async () => {
  const { project } = await addProject(t);
  const text = '业务验收';
  const { body: own } = await t.call(upsertWorkbenchTodoOp, { date, title: text, projectId: project.id });
  const { body: other } = await t.call(upsertWorkbenchTodoOp, { date, title: text });
  const scoped = { ...input, evidenceKeys: ['todo:' + own.id] };
  const [evidence, invalid, accepted] = await runAssistantTurn(
    t,
    id,
    script()
      .callDeferredTool(activity, { ...period, projectIds: project.id })
      .callDeferredTool(save, { ...scoped, tomorrowSuggestions: [{ text, todoId: other.id }] })
      .callDeferredTool(save, { ...scoped, tomorrowSuggestions: [{ text, todoId: own.id }] }),
  );
  expect(evidence?.result).toMatchObject({ report: { todos: [{ id: own.id }] } });
  expect(invalid).toMatchObject({ isError: true, result: { code: ErrorCode.WorkbenchReportInvalid } });
  expect(accepted?.isError).toBe(false);
  const approval = await onlyApproval();
  expect(approval.input.tomorrowSuggestions).toEqual([{ text, todoId: own.id }]);
  expect((await t.call(listWorkbenchTodosOp, {})).body.items).toHaveLength(2);
  expect((await t.call(confirmAssistantCallOp, { id: approval.id })).body.result?.ok).toBe(true);
  expect(await reports()).toMatchObject([{ tomorrowSuggestions: [{ text, todoId: own.id }] }]);
  expect((await t.call(listWorkbenchTodosOp, {})).body.items).toHaveLength(2);
});
