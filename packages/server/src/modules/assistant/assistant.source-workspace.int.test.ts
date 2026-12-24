import {
  AssistantPage,
  AttemptKind,
  AttemptStatus,
  askFromConversationOp,
  askKnowledgeOp,
  confirmAssistantCallOp,
  createConversationOp,
  createDeckFromConversationOp,
  createDeckOp,
  createDesignOp,
  DeckMaterialKind,
  DevelopmentRole,
  ErrorCode,
  getDeckOp,
  getKnowledgeOp,
  listConfirmationsOp,
  listDecksOp,
  listDesignsOp,
  listDesignTemplatesOp,
  listKnowledgeOp,
  McpToolName,
  ServerEventType,
  SlideLayout,
  sendAssistantMessageOp,
  stopKnowledgeOp,
  updateConversationOp,
  updateSettingsOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { threeCheckouts } from '../../../test/helpers/checkouts.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';

let t: TestApp;
beforeEach(async () => {
  t = await createTestApp();
});
afterEach(() => t.close());

const deck = { brief: '核算退款', materials: [{ kind: DeckMaterialKind.Text, content: '分析付款步骤' }] };
const question = '核对本地文件';
const researcher = { agent: 'aw-researcher' };
const writer = { agent: 'aw-slides' };

async function submit(id: string, behavior: ReturnType<typeof script>) {
  const start = t.fake.toolCalls.length;
  t.fake.enqueue(behavior);
  const done = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
  expect(
    (
      await t.call(sendAssistantMessageOp, {
        id,
        text: '核对工作区',
        context: { page: AssistantPage.Home, params: {} },
      })
    ).status,
  ).toBe(200);
  await done;
  return t.fake.toolCalls.slice(start);
}

async function card(id: string, operationId: string) {
  const row = (await t.call(listConfirmationsOp, { id })).body.items.find((item) => item.operationId === operationId);
  if (!row) throw new Error('Expected a pending confirmation');
  return row;
}

it('P2 资料文稿沿用材料归属，点选项目的文稿和知识问答由同一对话关联到 WB', async () => {
  const { project, b } = await threeCheckouts(t);
  const source = { id: b.id };
  const projectId = project.id;
  t.fake.enqueue(script().hang(), writer);
  const plain = await t.call(createDeckFromConversationOp, { source, deck });
  expect(plain.status).toBe(201);
  expect(plain.body.project).toBeNull();
  expect(plain.body.workspaceId).toBeUndefined();
  t.fake.enqueue(script().hang(), writer);
  const bound = await t.call(createDeckFromConversationOp, { source, deck: { ...deck, projectId } });
  expect(bound.body).toMatchObject({ project: { id: projectId }, workspaceId: b.workspace.id });
  t.fake.enqueue(script().hang(), researcher);
  const asked = await t.call(askFromConversationOp, { source, question: { projectId, question } });
  expect(asked.body).toMatchObject({ project: { id: projectId, repoPath: b.directory }, workspaceId: b.workspace.id });
});

it('P2 项目型文稿批准时核对 WB，专员运行在所选目录，纯材料题不自动授权项目', async () => {
  const { main, a, b, project } = await threeCheckouts(t);
  const results = await submit(
    b.id,
    script()
      .callDeferredTool('decks_create', { ...deck, projectId: project.id })
      .callDeferredTool('decks_create', deck),
  );
  expect(results).toMatchObject([
    { result: { status: 'needs_confirmation' } },
    { result: { status: 'needs_confirmation' } },
  ]);
  const items = (await t.call(listConfirmationsOp, { id: b.id })).body.items;
  const bound = items.find((item) => item.gitTarget);
  const plain = items.find((item) => !item.gitTarget);
  if (!bound || !plain) throw new Error('Expected a project and a material proposal');
  expect(plain.input).not.toHaveProperty('projectId');
  expect(bound.gitTarget).toMatchObject({
    projectId: project.id,
    workspaceId: b.workspace.id,
    head: b.initial.head,
    branch: b.initial.branch,
  });
  expect((await t.call(confirmAssistantCallOp, { id: bound.id, alwaysAllow: true })).status).toBe(400);
  t.fake.enqueue(script().hang(), writer);
  expect((await t.call(confirmAssistantCallOp, { id: bound.id })).body.result).toMatchObject({
    ok: true,
    output: { project: { id: project.id }, workspaceId: b.workspace.id },
  });
  expect(t.fake.prompts.find((p) => p.agent === writer.agent)?.directory).toBe(b.directory);
  const [created] = (await t.call(listDecksOp, {})).body.items;
  if (!created) throw new Error('Expected a presentation');
  expect((await t.call(getDeckOp, { id: created.id })).body.runs[0]?.codeLocation).toEqual({
    branch: b.initial.branch,
    head: b.initial.head,
  });
  for (const tree of [main, a, b]) expect(await tree.snapshot()).toEqual(tree.initial);
});

it.each(['批准前提交', '排队后提交', '排队后换分支'] as const)(
  'P3 文稿读取已选工作区的实际版本 · %s',
  async (change) => {
    const { main, a, b, project } = await threeCheckouts(t);
    await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1 });
    await submit(b.id, script().callDeferredTool('decks_create', { ...deck, projectId: project.id }));
    const pending = await card(b.id, createDeckOp.id);
    expect(pending.gitTarget?.head).toBe(b.initial.head);
    t.fake.enqueue(script().hang(), researcher);
    const hold = await t.call(askKnowledgeOp, { projectId: project.id, main: true, question: '占用模型槽' });
    expect(hold.status).toBe(201);
    const commit = () => b.git('commit', '-qm', 'advance');
    if (change === '批准前提交') await commit();
    const confirmation = await t.call(confirmAssistantCallOp, { id: pending.id });
    expect(confirmation.body.result).toMatchObject({ ok: true });
    const [created] = (await t.call(listDecksOp, {})).body.items;
    if (!created) throw new Error('Expected the project deck');
    const run = async () => (await t.call(getDeckOp, { id: created.id })).body.runs[0];
    const queued = await run();
    expect(queued?.attempt.status).toBe(AttemptStatus.Queued);
    if (change === '排队后提交') await commit();
    if (change === '排队后换分支') await b.git('switch', '-c', 'new-branch');
    const current = await b.snapshot();
    t.fake.enqueue(
      script().callTool('submit_outline', {
        title: '退款核对',
        understanding: { audience: '项目组', duration: '五分钟', assumptions: ['熟悉支付'] },
        slides: [
          { layout: SlideLayout.Cover, title: '退款', points: ['范围'] },
          { layout: SlideLayout.Bullets, title: '核对项', points: ['申请', '金额'] },
          { layout: SlideLayout.Steps, title: '办理', points: ['申请', '复核'] },
        ],
      }),
      writer,
    );
    const ended = waitForEvent(
      t.app.events,
      ServerEventType.AttemptUpdated,
      (e) => e.attempt.id === queued?.attempt.id && e.attempt.endedAt !== null,
    );
    await t.call(stopKnowledgeOp, { id: hold.body.id });
    await ended;
    await t.fake.settled();
    const saved = await run();
    const prompt = t.fake.prompts.find((p) => p.agent === writer.agent);
    if (change === '排队后换分支') {
      expect(saved?.attempt).toMatchObject({
        status: AttemptStatus.Failed,
        error: { code: ErrorCode.AssistantWorkspaceUnavailable },
      });
      expect(prompt).toBeUndefined();
    } else {
      expect(current.head).not.toBe(b.initial.head);
      expect(saved?.attempt.status).toBe(AttemptStatus.Succeeded);
      expect(saved?.codeLocation).toEqual({ branch: b.initial.branch, head: current.head });
      expect(prompt?.directory).toBe(b.directory);
    }
    expect(await main.snapshot()).toEqual(main.initial);
    expect(await a.snapshot()).toEqual(a.initial);
    expect(await b.snapshot()).toEqual(current);
  },
);

it('P2 省略项目和工作区时，知识专员的引用取自 WB，模板推荐和设计扫描也绑定 WB', async () => {
  const { main, a, b, project } = await threeCheckouts(t);
  await b.write('go.mod', 'module example.com/refund\n');
  t.fake.enqueue(
    script().callTool(McpToolName.SubmitAnswer, {
      answer: '工作区证据 [1]',
      citations: [{ type: 'file', path: 'marker.txt', start_line: 1, end_line: 1 }],
    }),
    researcher,
  );
  const researched = waitForEvent(
    t.app.events,
    ServerEventType.AttemptUpdated,
    ({ attempt }) => attempt.kind === AttemptKind.Research && attempt.endedAt !== null,
  );
  const actions = await submit(
    b.id,
    script()
      .callDeferredTool('designs_listTemplates', {})
      .callDeferredTool('designs_create', {})
      .callDeferredTool('knowledge_ask', { question }),
  );
  expect(actions[0]?.result).toMatchObject({
    workspaceId: b.workspace.id,
    suggested: { techStack: expect.arrayContaining(['Go']) },
  });
  expect(actions[1]?.result).toMatchObject({ status: 'needs_confirmation' });
  expect(actions[2]?.result).toMatchObject({ status: 'researching' });
  expect((await researched).attempt.status).toBe(AttemptStatus.Succeeded);
  await t.fake.settled();
  const item = (await t.call(listKnowledgeOp, { projectId: project.id })).body.items[0];
  if (!item) throw new Error('Expected knowledge');
  const detail = (await t.call(getKnowledgeOp, { id: item.id })).body;
  expect(detail.workspaceId).toBe(b.workspace.id);
  expect(detail.turns[0]?.codeLocation).toEqual({ branch: b.initial.branch, head: b.initial.head });
  expect(detail.turns[0]?.citations[0]).toMatchObject({ excerpt: 'WB_DIRTY' });
  const draft = await card(b.id, createDesignOp.id);
  expect(draft.gitTarget).toMatchObject({ workspaceId: b.workspace.id, branch: b.initial.branch });
  const created = await t.call(confirmAssistantCallOp, { id: draft.id });
  expect(created.body.result).toMatchObject({
    ok: true,
    output: {
      projectId: project.id,
      workspaceId: b.workspace.id,
      sourceSnapshot: { branch: b.initial.branch, techStack: expect.arrayContaining(['Go']) },
    },
  });
  expect(await a.snapshot()).toEqual(a.initial);
  expect(await main.snapshot()).toEqual(main.initial);
});

it.each(['切换分支', '撤销角色'] as const)('P4 %s后不能批准已选工作区的文稿和设计', async (change) => {
  const { b, project } = await threeCheckouts(t);
  await submit(
    b.id,
    script()
      .callDeferredTool('decks_create', { ...deck, projectId: project.id })
      .callDeferredTool('designs_create', {}),
  );
  if (change === '切换分支') await b.git('switch', '-c', 'new-branch');
  else expect((await t.call(updateConversationOp, { id: b.id, agentId: DevelopmentRole.Readonly })).status).toBe(200);
  for (const operation of [createDeckOp, createDesignOp]) {
    const pending = await card(b.id, operation.id);
    expect((await t.call(confirmAssistantCallOp, { id: pending.id })).body.result).toMatchObject({ ok: false });
  }
  expect((await t.call(listDecksOp, {})).body.items).toEqual([]);
  expect((await t.call(listDesignsOp, {})).body.items).toEqual([]);
  expect(t.fake.prompts.some((p) => p.agent === writer.agent)).toBe(false);
});

it('P1 无默认检出时先区分目录，显式选主目录，不接受冲突位置', async () => {
  const { project, a, b } = await threeCheckouts(t);
  const projectId = project.id;
  const { id } = (await t.call(createConversationOp, { projectId })).body;
  const input = { projectId, workspaceId: a.workspace.id, main: true } as const;
  const result = await submit(
    id,
    script()
      .callDeferredTool('designs_listTemplates', {})
      .callDeferredTool('designs_listTemplates', { main: true })
      .callDeferredTool('designs_listTemplates', { workspaceId: b.workspace.id }),
  );
  expect(result[0]?.result).toMatchObject({
    code: ErrorCode.ValidationFailed,
    details: { issues: [{ path: ['workspaceId'] }] },
  });
  expect(result[1]?.isError).toBe(false);
  expect(result[1]?.result).not.toHaveProperty('workspaceId');
  expect(result[2]?.result).toMatchObject({ workspaceId: b.workspace.id });
  expect((await t.call(listDesignTemplatesOp, { projectId, main: true })).status).toBe(200);
  expect((await t.call(listDesignTemplatesOp, input)).status).toBe(400);
  expect((await t.call(askKnowledgeOp, { question, ...input })).status).toBe(400);
  expect((await t.call(createDeckOp, { ...deck, ...input })).status).toBe(400);
  expect((await t.call(createDesignOp, input)).status).toBe(400);
});

it('P2 从问答资料推导文稿项目时，在批准之前解析实际检出并保留资料原文', async () => {
  const { b, project } = await threeCheckouts(t);
  t.fake.enqueue(
    script().callTool(McpToolName.SubmitAnswer, {
      answer: '工作区证据 [1]',
      citations: [{ type: 'file', path: 'marker.txt', start_line: 1, end_line: 1 }],
    }),
    researcher,
  );
  const ended = waitForEvent(
    t.app.events,
    ServerEventType.AttemptUpdated,
    ({ attempt }) => attempt.kind === AttemptKind.Research && attempt.endedAt !== null,
  );
  const item = (await t.call(askKnowledgeOp, { projectId: project.id, workspaceId: b.workspace.id, question })).body;
  expect((await ended).attempt.status).toBe(AttemptStatus.Succeeded);
  await t.fake.settled();
  // 材料归属也会决定写作者读哪份代码。先显示由问答推导的项目，再核对批准后的实际目录。
  const report = { brief: '汇报检出结果', materials: [{ kind: DeckMaterialKind.Knowledge, conversationId: item.id }] };
  await submit(b.id, script().callDeferredTool('decks_create', report));
  const fromMaterial = await card(b.id, createDeckOp.id);
  expect(fromMaterial.gitTarget).toMatchObject({ projectId: project.id, workspaceId: b.workspace.id });
  t.fake.enqueue(script().hang(), writer);
  const deck = await t.call(confirmAssistantCallOp, { id: fromMaterial.id });
  expect(deck.body.result).toMatchObject({
    ok: true,
    output: { workspaceId: b.workspace.id, materials: [{ refId: item.id }] },
  });
  expect(t.fake.sessions.some((s) => s.agent === writer.agent && s.directory === b.directory)).toBe(true);

  expect(t.fake.prompts.find((p) => p.agent === writer.agent)?.text).toContain('WB_DIRTY');
});
