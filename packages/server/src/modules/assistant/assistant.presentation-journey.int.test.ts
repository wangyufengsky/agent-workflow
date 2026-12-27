import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AssistantPage,
  AssistantToolName,
  AttemptKind,
  AttemptStatus,
  askFromConversationOp,
  collaborationSourceOp,
  confirmAssistantCallOp,
  createConversationOp,
  createDeckFromConversationOp,
  createTaskOp,
  DeckStatus,
  DevelopmentRole,
  EntityKind,
  ErrorCode,
  generateDeckOp,
  getDeckOp,
  getKnowledgeOp,
  getTaskOp,
  InboxKind,
  isAttemptActive,
  listCollaborationsOp,
  listDelegationsOp,
  listTasksOp,
  NodeStatus,
  ServerEventType,
  SlideLayout,
  updateSlideOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { z } from 'zod';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { pendingApprovals, requestApproval, runAssistantTurn } from '../../../test/helpers/assistant-tools.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject, nodeReaches, workflowId } from '../../../test/helpers/tasks.ts';

let t: TestApp;
let id: string;
let projectId: string;
let directory: string;
const policy = '退款开关默认关闭，需商户申请。';
const title = '退款上线汇报';

beforeEach(async () => {
  t = await createTestApp();
  const { project, repo } = await addProject(t, {
    files: { 'refund.ts': 'export const refundEnabled = false;', 'policy.md': policy },
    checkCommand: null,
  });
  directory = repo.path;
  projectId = project.id;
  id = (await t.call(createConversationOp, { projectId })).body.id;
});
afterEach(() => t.close());

const done = (kind: AttemptKind) =>
  waitForEvent(
    t.app.events,
    ServerEventType.AttemptUpdated,
    ({ attempt }) => attempt.kind === kind && !isAttemptActive(attempt.status),
  );
const deck = async (deckId: string) => (await t.call(getDeckOp, { id: deckId })).body;

async function presentation(conversationId: string, label: string) {
  const slides = [
    { layout: SlideLayout.Cover, title, subtitle: label },
    { layout: SlideLayout.Bullets, title: '默认开启', bullets: ['待核实'] },
    { layout: SlideLayout.Ending, title: '下一步', subtitle: label },
  ];
  t.fake.enqueue(
    script().callTool('submit_outline', {
      title,
      understanding: { audience: '商户', duration: '五分钟', assumptions: ['已签约'] },
      slides: slides.map(({ layout, title }) => ({ layout, title, points: [label] })),
    }),
    { agent: 'aw-slides' },
  );
  const outlined = done(AttemptKind.DeckOutline);
  const created = await t.call(createDeckFromConversationOp, {
    source: { id },
    deck: { brief: title, materials: [{ kind: 'knowledge', conversationId }] },
  });
  expect(created.status, created.raw.body).toBe(201);
  expect((await outlined).attempt.status).toBe(AttemptStatus.Succeeded);
  const writer = script();
  for (const [i, content] of slides.entries()) writer.callTool('submit_slide', { page: i + 1, content, notes: label });
  t.fake.enqueue(writer, { agent: 'aw-slides' });
  const written = done(AttemptKind.DeckSlides);
  expect((await t.call(generateDeckOp, { id: created.body.id })).status).toBe(200);
  expect((await written).attempt.status).toBe(AttemptStatus.Succeeded);
  await t.fake.settled();
  const result = await deck(created.body.id);
  expect(result).toMatchObject({
    title,
    status: DeckStatus.Ready,
    project: { id: projectId },
    materials: [{ kind: 'knowledge', refId: conversationId }],
  });
  return result;
}

async function evidence() {
  const replied = waitForEvent(
    t.app.events,
    ServerEventType.AssistantUpdated,
    (c) => c.id === id && !c.busy && c.usage.turns === 2,
  );
  const code = await readFile(join(directory, 'refund.ts'), 'utf8');
  t.fake.enqueue(script().text(code), { agent: 'readonly', directory });
  await runAssistantTurn(
    t,
    id,
    script().callAppTool(AssistantToolName.SessionSpawn, { goal: '读取 refund.ts 的开关声明' }),
    { text: '查退款开关' },
  );
  await replied;
  const [child] = (await t.call(listDelegationsOp, { id })).body.items;
  if (!child) throw new Error('Missing delegated evidence');
  expect(child).toMatchObject({ targetProjectId: projectId, role: DevelopmentRole.Readonly, directory, result: code });
  t.fake.enqueue(
    script().callTool('submit_answer', {
      answer: '商户须主动申请 [1]。',
      citations: [{ type: 'file', path: 'policy.md', start_line: 1, end_line: 1 }],
    }),
    { agent: 'aw-researcher' },
  );
  const answered = done(AttemptKind.Research);
  const asked = await t.call(askFromConversationOp, {
    source: { id },
    question: { projectId, question: '商户默认享有退款权限吗？' },
  });
  expect(asked.status).toBe(201);
  expect((await answered).attempt.status).toBe(AttemptStatus.Succeeded);
  await t.fake.settled();
  const knowledge = (await t.call(getKnowledgeOp, { id: asked.body.id })).body;
  const [answer] = knowledge.turns;
  if (!answer) throw new Error('Missing answer');
  expect(knowledge.project).toMatchObject({ id: projectId, repoPath: directory });
  expect(answer.citations).toMatchObject([{ path: 'policy.md', excerpt: policy }]);
  return { child, code, knowledge, turnId: answer.id };
}

it('从 PPT 第 2 页回查下级会话和问答，再按结论改原页，同名文稿与待答任务不动', async () => {
  const { child, code, knowledge, turnId } = await evidence();
  const original = await presentation(knowledge.id, '本期');
  const other = await presentation(knowledge.id, '上期');
  const [, second] = original.slides;
  const [, unrelated] = other.slides;
  if (!second || !unrelated) throw new Error('Missing selected slide');
  const origin = (await t.call(collaborationSourceOp, { kind: EntityKind.Deck, id: original.id })).body.source;
  expect(origin).toMatchObject({ conversationId: id, available: true });
  const create = await requestApproval(
    t,
    id,
    createTaskOp,
    {
      projectId,
      workflowId: await workflowId(t, 'bugfix'),
      requirement: '修复对账问题',
      start: true,
    },
    { text: '另开任务修复对账' },
  );
  t.fake.enqueue(script().ask({ question: '对账日是哪天？', blocking: true }), { title: '· 定位根因' });
  const waiting = nodeReaches(t, 'locate', NodeStatus.WaitingInput);
  const task = await create();
  await waiting;
  const state = async () => ({
    other: await deck(other.id),
    tasks: (await t.call(listTasksOp, {})).body.items,
    task: (await t.call(getTaskOp, { id: task.id })).body,
    knowledge: (await t.call(getKnowledgeOp, { id: knowledge.id })).body,
    links: (await t.call(listCollaborationsOp, { id })).body.items.map((item) => item.id).sort(),
  });
  const before = await state();
  expect(before.links).toEqual([original.id, other.id, task.id, knowledge.id, child.id].sort());
  expect(before.task.openInbox).toMatchObject([{ kind: InboxKind.Question, payload: { question: '对账日是哪天？' } }]);
  const calls = await runAssistantTurn(
    t,
    id,
    script()
      .callDeferredTool('decks_get', { id: original.id })
      .callAppTool(AssistantToolName.SessionRead, { targetSessionId: child.childId, limit: 1 })
      .callDeferredTool('knowledge_get', { id: knowledge.id })
      .callDeferredTool('knowledge_citation', { turnId, index: 1 }),
    {
      text: '这页说默认开启，和刚才的代码、问答对得上吗？',
      context: { page: AssistantPage.PptDeck, params: { deckId: original.id, slideId: second.id } },
    },
  );
  expect(t.fake.prompts.at(-1)?.text).toContain(`deck id ${original.id}`);
  expect(t.fake.prompts.at(-1)?.text).toContain(`slide id ${second.id}`);
  expect(calls).toMatchObject([
    { isError: false, result: original },
    { isError: false, result: { sessionId: child.childId, projectId, messages: [{ role: 'Assistant', text: code }] } },
    { isError: false, result: knowledge },
    { isError: false, result: { path: 'policy.md', changed: false, lines: [policy] } },
  ]);
  expect(await pendingApprovals(t, id)).toEqual([]);
  expect(await deck(original.id)).toEqual(original);
  expect(await state()).toEqual(before);

  const selected = getDeckOp.output.parse(calls[0]?.result);
  const page = selected.slides.find((s) => s.seq === 2);
  if (!page) throw new Error('Missing original page in MCP result');
  const edit: z.input<typeof updateSlideOp.input> = {
    id: selected.id,
    slideId: page.id,
    content: {
      layout: SlideLayout.TwoColumn,
      title: '默认关闭',
      left: { heading: '代码', bullets: [code] },
      right: { heading: '规则', bullets: [policy] },
    },
    notes: '商户申请后再开启',
  };
  const change = await requestApproval(t, id, updateSlideOp, edit, {
    text: '按刚才的结论改',
    context: {
      page: AssistantPage.PptDeck,
      params: { deckId: other.id, slideId: unrelated.id },
    },
  });
  expect(await deck(original.id)).toEqual(original);
  const saved = await change();
  expect(saved.id).toBe(original.id);
  expect(saved.slides[1]).toMatchObject({ id: second.id, seq: 2, content: edit.content, notes: edit.notes });
  expect(saved.slides.filter((s) => s.id !== second.id)).toEqual(original.slides.filter((s) => s.id !== second.id));
  expect(await deck(original.id)).toEqual(saved);
  expect(await state()).toEqual(before);
});

it.each([true, false])('批准整页替换仅在目标页改过时提示重新核对 · 同页 %s', async (same) => {
  const { knowledge } = await evidence();
  const doc = await presentation(knowledge.id, '本期');
  const [cover, page] = doc.slides;
  if (!cover || !page) throw new Error('Missing slides');
  const content = { layout: SlideLayout.Bullets, title: '助手提议', bullets: ['申请后开启'] };
  await requestApproval(
    t,
    id,
    updateSlideOp,
    { id: doc.id, slideId: page.id, content, notes: '新稿' },
    { text: '更新第二页' },
  );
  const [card] = await pendingApprovals(t, id);
  if (!card) throw new Error('Missing approval');
  const manual = await t.call(updateSlideOp, {
    id: doc.id,
    slideId: same ? page.id : cover.id,
    content: { layout: same ? SlideLayout.Bullets : SlideLayout.Cover, title: '人工保存' },
  });
  expect(manual.status).toBe(200);
  const { body } = await t.call(confirmAssistantCallOp, { id: card.id });
  await t.fake.settled();
  expect(body.result).toMatchObject(same ? { ok: false, error: { code: ErrorCode.DeckSlideChanged } } : { ok: true });
  const saved = await deck(doc.id);
  expect(saved.slides[same ? 1 : 0]?.content).toMatchObject({ title: '人工保存' });
  if (!same) expect(saved.slides[1]?.content).toEqual(content);
});
