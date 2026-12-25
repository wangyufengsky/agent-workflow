import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SkillName } from '@aw/builtin';
import {
  AssistantPage,
  askKnowledgeOp,
  builtinSkillId,
  confirmAssistantCallOp,
  createDbConnectionOp,
  createDeckFromConversationOp,
  createDeckOp,
  createDesignOp,
  DbTlsMode,
  DbType,
  ErrorCode,
  getConversationOp,
  getKnowledgeOp,
  getWorkbenchDayOp,
  listConversationsOp,
  listDbConnectionsOp,
  listKnowledgeOp,
  listProjectsOp,
  MCP_APP_TOOLS,
  McpToolName,
  PermissionMode,
  ServerEventType,
  sendAssistantMessageOp,
  setConversationPermissionModeOp,
  setKnowledgePermissionModeOp,
  setProjectDbConnectionsOp,
  startGitReviewOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { type DelegatedFixture, delegatedFixture } from '../../../test/helpers/assistant.delegated-fixture.ts';
import { runDeferredTool } from '../../../test/helpers/assistant-tools.ts';
import { testCipher } from '../../../test/helpers/cipher.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';

let t: TestApp;
let projectId: string;
let other: string;
let parent: string;
let delegate: DelegatedFixture['delegate'];
let draft: DelegatedFixture['draft'];
const denied = { isError: true, result: { code: ErrorCode.AssistantDelegationScope } };

beforeEach(async () => {
  t = await createTestApp({ cipher: testCipher });
  ({ projectId, other, parent, delegate, draft } = await delegatedFixture(t));
});
afterEach(async () => t.close());

async function link(id: string, name: string) {
  const db = await t.call(createDbConnectionOp, {
    name,
    host: '127.0.0.1',
    port: 3306,
    database: 'fixture',
    username: 'fixture',
    password: '',
    type: DbType.Mysql,
    tlsMode: DbTlsMode.Off,
  });
  expect(db.status).toBe(201);
  expect((await t.call(setProjectDbConnectionsOp, { id, connectionIds: [db.body.id] })).status).toBe(200);
  return db.body.id;
}
it('P4 委派 Build 仍可看本项目和设计，不再推荐新建项目、初始化其他仓库或给出相应参数', async () => {
  const projects = (await t.call(listProjectsOp, {})).body;
  const { calls, cards } = await delegate(
    script()
      .callAppTool(MCP_APP_TOOLS, { action: 'search', query: 'git-init' })
      .callAppTool(MCP_APP_TOOLS, { action: 'describe', query: 'projects' })
      .callAppTool(MCP_APP_TOOLS, { action: 'describe', query: 'projects_previewGitInit' })
      .callDeferredTool('projects_create', {})
      .callDeferredTool('projects_initGit', { repoPath: t.dataDir })
      .callAppTool('projects_list', {})
      .callDeferredTool(McpToolName.SearchDesigns, { query: '退款' }),
  );
  const unavailable = { isError: true, result: { code: ErrorCode.McpToolNotAllowed } };
  expect(calls).toMatchObject([
    { isError: false, result: { items: [] } },
    { isError: false, result: { tools: [{ name: 'projects_get' }], direct: ['projects_list'] } },
    unavailable,
    unavailable,
    unavailable,
    { isError: false, result: { items: [{ id: projectId }] } },
    { isError: false, result: { items: [] } },
  ]);
  expect(JSON.stringify(calls.slice(2, 5).map(({ result }) => result))).not.toContain('inputSchema');
  expect(cards).toEqual([]);
  expect((await t.call(listProjectsOp, {})).body).toEqual(projects);
});

it('P4 同一项目的数据库调查只在有关联连接时可发现，解除后不能沿用旧定义', async () => {
  const discover = () => script().callAppTool(MCP_APP_TOOLS, { action: 'search', query: 'investigate_database' });
  const ask = async (actions: ReturnType<typeof script>) => {
    const start = t.fake.toolCalls.length;
    t.fake.enqueue(actions);
    expect(
      (
        await t.call(sendAssistantMessageOp, {
          id: parent,
          text: '查看调查能力',
          context: { page: AssistantPage.Home, params: {} },
        })
      ).status,
    ).toBe(200);
    await t.fake.settled();
    return t.fake.toolCalls.slice(start);
  };
  expect(await ask(discover())).toMatchObject([{ result: { items: [] } }]);
  await link(projectId, 'my-db');
  expect(await ask(discover())).toMatchObject([{ result: { items: [{ name: 'investigate_database' }] } }]);
  expect((await t.call(setProjectDbConnectionsOp, { id: projectId, connectionIds: [] })).status).toBe(200);
  expect(
    await ask(discover().callDeferredTool('investigate_database', { connection: 'my-db', question: '总数' })),
  ).toMatchObject([{ result: { items: [] } }, { isError: true, result: { code: ErrorCode.McpToolNotAllowed } }]);
});

it('委派资料按现有关联限制数据库，批准前撤销关联不再允许执行', async () => {
  const mine = await link(projectId, 'my-db');
  const theirs = await link(other, 'other-db');
  const shared = await link(projectId, 'shared-db');
  expect((await t.call(setProjectDbConnectionsOp, { id: projectId, connectionIds: [mine, shared] })).status).toBe(200);
  expect((await t.call(setProjectDbConnectionsOp, { id: other, connectionIds: [theirs, shared] })).status).toBe(200);
  const { calls, cards } = await delegate(
    script()
      .callDeferredTool('databases_list')
      .callDeferredTool('databases_update', { id: theirs, name: '外部' })
      .callDeferredTool('projects_setDbConnections', { id: projectId, connectionIds: [theirs] })
      .callDeferredTool('databases_delete', { id: shared })
      .callDeferredTool('databases_update', { id: shared, name: '改名' })
      .callDeferredTool('databases_update', { id: mine, name: '新名' }),
  );
  expect(calls).toMatchObject([
    {
      isError: false,
      result: {
        items: expect.arrayContaining([expect.objectContaining({ id: mine }), expect.objectContaining({ id: shared })]),
      },
    },
    denied,
    denied,
    denied,
    denied,
    { isError: false, result: { status: 'needs_confirmation' } },
  ]);
  expect(JSON.stringify(calls)).not.toContain(other);
  expect(JSON.stringify(calls[0])).not.toContain(theirs);
  expect(calls[3]?.result).toMatchObject({ message: expect.stringContaining('shared') });
  expect(cards).toHaveLength(1);
  const [card] = cards;
  if (!card) throw new Error('Missing database confirmation');
  expect((await t.call(setProjectDbConnectionsOp, { id: projectId, connectionIds: [] })).status).toBe(200);
  expect((await t.call(confirmAssistantCallOp, { id: card.id })).body.result).toMatchObject({
    ok: false,
    error: { code: ErrorCode.AssistantDelegationScope },
  });
  expect((await t.call(listDbConnectionsOp, {})).body.items.map((i) => i.name).sort()).toEqual([
    'my-db',
    'other-db',
    'shared-db',
  ]);
});

it('隔离委派续问未绑定代码的数据库线程，仍受项目、来源与权限约束', async () => {
  const researcher = { agent: 'aw-researcher' };
  async function start(id: string, name: string) {
    await link(id, name);
    t.fake.enqueue(script().callTool('submit_answer', { answer: '首次核对', citations: [] }), researcher);
    const first = await t.call(askKnowledgeOp, {
      projectId: id,
      question: '只核对数据库',
      sources: { code: false, docs: false, database: true, web: false },
    });
    expect(first.status).toBe(201);
    await t.fake.settled();
    const thread = (await t.call(getKnowledgeOp, { id: first.body.id })).body;
    expect(thread.workspaceId).toBeUndefined();
    expect(thread.turns).toMatchObject([{ answer: '首次核对' }]);
    return thread.id;
  }
  const mine = await start(projectId, 'my-db');
  const theirs = await start(other, 'other-db');
  t.fake.enqueue(
    script()
      .callTool('read_office_file', { path: 'hidden.docx' })
      .callTool('submit_answer', { answer: '仅沿用数据库', citations: [] }),
    researcher,
  );
  const {
    id: child,
    calls,
    cards,
  } = await delegate(
    script()
      .callDeferredTool('knowledge_followUp', { id: theirs, question: '再核对' })
      .callDeferredTool('knowledge_followUp', { id: mine, question: '再核对' }),
  );
  expect(calls.filter((call) => call.requestedName === 'knowledge_followUp')).toMatchObject([
    denied,
    { isError: false },
  ]);
  expect(cards).toEqual([]);
  expect(t.fake.toolCalls.find((call) => call.name === 'read_office_file')?.result).toMatchObject({
    code: ErrorCode.McpToolNotAllowed,
  });
  expect((await t.call(getKnowledgeOp, { id: theirs })).body.turns).toHaveLength(1);
  const turns = (await t.call(getKnowledgeOp, { id: mine })).body.turns;
  expect(turns).toMatchObject([{ answer: '首次核对' }, { answer: '仅沿用数据库' }]);
  expect(turns[1]?.codeLocation).toBeUndefined();
  // 问答结果会单独唤醒下级。原生模型完成不代表回传结束，子级运行中不能撤销其已取得的权限。
  if (t.app.services.assistant.get(child).busy)
    await waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (chat) => chat.id === child && !chat.busy);
  expect(
    (await t.call(setConversationPermissionModeOp, { id: parent, permissionMode: PermissionMode.Ask })).status,
  ).toBe(200);
  expect((await t.call(setKnowledgePermissionModeOp, { id: mine, permissionMode: PermissionMode.Full })).status).toBe(
    200,
  );
  const refused = await delegate(
    script().callDeferredTool('knowledge_followUp', { id: mine, question: '不能扩大权限' }),
  );
  expect(refused.calls).toMatchObject([denied]);
  expect((await t.call(getKnowledgeOp, { id: mine })).body.turns).toHaveLength(2);
});

it('委派资料的问答历史按项目，引用现场与继续执行沿原工作树，直接登记可读主目录', async () => {
  async function research(id: string) {
    t.fake.enqueue(
      script().callTool('submit_answer', {
        answer: '见 [1]',
        citations: [{ type: 'file', path: 'README.md', start_line: 1, end_line: 1 }],
      }),
      { agent: 'aw-researcher' },
    );
    const asked = await t.call(askKnowledgeOp, { projectId: id, question: '说明文档在哪里？' });
    expect(asked.status).toBe(201);
    await t.fake.settled();
    const [turn] = (await t.call(getKnowledgeOp, { id: asked.body.id })).body.turns;
    if (turn?.citations.length !== 1) throw new Error('Missing citation');
    return { id: asked.body.id, turnId: turn.id };
  }
  const mine = await research(projectId);
  const theirs = await research(other);
  const { calls, cards } = await delegate(
    script()
      .callDeferredTool('knowledge_list', { limit: 1 })
      .callDeferredTool('knowledge_get', { id: mine.id })
      .callDeferredTool('knowledge_get', { id: theirs.id })
      .callDeferredTool('knowledge_citation', { turnId: theirs.turnId, index: 1 })
      .callDeferredTool('knowledge_citation', { turnId: mine.turnId, index: 1 })
      .callDeferredTool('knowledge_followUp', { id: theirs.id, question: '再核对' })
      .callDeferredTool('knowledge_followUp', { id: mine.id, question: '再核对' }),
  );
  expect(calls).toMatchObject([
    { isError: false, result: { items: [{ id: mine.id }], nextCursor: null } },
    { isError: false, result: { id: mine.id } },
    denied,
    denied,
    denied,
    denied,
    denied,
  ]);
  expect(cards).toEqual([]);
  for (const item of [mine, theirs]) expect((await t.call(getKnowledgeOp, { id: item.id })).body.turns).toHaveLength(1);
  const direct = await delegate(
    script().callDeferredTool('knowledge_citation', { turnId: mine.turnId, index: 1 }),
    false,
  );
  expect(direct.calls).toMatchObject([{ isError: false, result: { path: 'README.md' } }]);
  expect(
    (await t.call(setKnowledgePermissionModeOp, { id: mine.id, permissionMode: PermissionMode.Full })).status,
  ).toBe(200);
  expect(
    (await t.call(setConversationPermissionModeOp, { id: parent, permissionMode: PermissionMode.Ask })).status,
  ).toBe(200);
  const limited = await delegate(
    script()
      .callDeferredTool('knowledge_get', { id: mine.id })
      .callDeferredTool('knowledge_followUp', { id: mine.id, question: '核实来源' }),
    false,
  );
  expect(limited.calls).toMatchObject([{ isError: false, result: { id: mine.id } }, denied]);
  expect(limited.calls[1]?.result).toMatchObject({ message: expect.stringContaining('broader permissions') });
  expect((await t.call(getKnowledgeOp, { id: mine.id })).body.turns).toHaveLength(1);
});

it('委派资料不能从执行或文稿入口访问另一工作树的未提交审查，直接登记仍能查看', async () => {
  const main = t.app.services.assistant.workspaceOf(parent);
  await writeFile(join(main.directory, 'README.md'), 'fixture change\n');
  const review = await t.call(startGitReviewOp, { id: projectId, target: { kind: 'worktree' } });
  expect(review.status).toBe(201);
  const id = review.body.attemptId;
  const isolated = await delegate(
    script()
      .callDeferredTool('attempts_get', { id })
      .callDeferredTool('attempts_abort', { id })
      .callDeferredTool('decks_create', {
        brief: '取得已存审查',
        materials: [{ kind: 'git_review', refId: review.body.id }],
      }),
  );
  expect(isolated.calls).toMatchObject([denied, denied, denied]);
  expect(isolated.cards).toEqual([]);
  const direct = await delegate(script().callDeferredTool('attempts_get', { id }), false);
  expect(direct.calls).toMatchObject([{ isError: false, result: { id } }]);
});

it('委派资料的设计与文稿保留本项目只读历史，拒绝借用外项目材料和他人无项目文稿', async () => {
  const task = await draft(other);
  const design = (await t.call(createDesignOp, { projectId })).body;
  const commitSha = design.sourceSnapshot.commitSha;
  if (!commitSha) throw new Error('设计测试需要有首条提交的临时仓库');
  const foreign = (await t.call(createDesignOp, { projectId: other })).body;
  const deck = (await t.call(createDeckOp, { projectId, brief: '项目稿' })).body;
  const otherDeck = (await t.call(createDeckOp, { projectId: other, brief: '另一个项目' })).body;
  const unbound = (await t.call(createDeckOp, { brief: '无项目稿' })).body;
  const { calls, cards } = await delegate(
    script()
      .callDeferredTool('designs_list')
      .callDeferredTool('designs_get', { id: design.id })
      .callDeferredTool('decks_list')
      .callDeferredTool('decks_get', { id: deck.id })
      .callDeferredTool('designs_staleness', { id: design.id, commitSha })
      .callDeferredTool('designs_get', { id: foreign.id })
      .callDeferredTool('designs_staleness', { id: design.id })
      .callDeferredTool('decks_get', { id: otherDeck.id })
      .callDeferredTool('decks_get', { id: unbound.id })
      .callDeferredTool('decks_reviseOutline', { id: deck.id })
      .callDeferredTool('export_deck', { deckId: unbound.id, format: 'pptx' })
      .callDeferredTool('decks_create', { brief: '引用', materials: [{ kind: 'task', taskId: task.id }] })
      .callDeferredTool('decks_create', {
        projectId,
        brief: '引用',
        materials: [{ kind: 'design', refId: foreign.id }],
      }),
  );
  expect(calls.slice(0, 5)).toMatchObject([
    { isError: false, result: { items: [{ id: design.id }] } },
    { isError: false, result: { id: design.id } },
    { isError: false, result: { items: [{ id: deck.id }] } },
    { isError: false, result: { id: deck.id } },
    { isError: false, result: { headSha: commitSha } },
  ]);
  expect(calls.slice(5)).toHaveLength(8);
  for (const call of calls.slice(5)) expect(call).toMatchObject(denied);
  expect(cards).toEqual([]);
});

it('委派资料允许用户在子会话亲自创建的无项目文稿，分页与显式项目筛选保持原义', async () => {
  const { id } = await delegate(script());
  const own = await t.call(createDeckFromConversationOp, {
    source: { id },
    deck: { brief: '用户材料', materials: [{ kind: 'text', content: '只用这里的资料' }] },
  });
  expect(own.status).toBe(201);
  const foreign = await t.call(createDeckOp, { brief: '其他来源' });
  expect(foreign.status).toBe(201);
  await t.fake.settled();
  const start = t.fake.toolCalls.length;
  t.fake.enqueue(
    script()
      .callDeferredTool('decks_list', { limit: 1 })
      .callDeferredTool('decks_list', { projectId })
      .callDeferredTool('decks_get', { id: own.body.id })
      .callDeferredTool('decks_get', { id: foreign.body.id })
      .text('已核实'),
  );
  expect(
    (await t.call(sendAssistantMessageOp, { id, text: '核实资料', context: { page: AssistantPage.Home, params: {} } }))
      .status,
  ).toBe(200);
  await t.fake.settled();
  expect(t.fake.toolCalls.slice(start)).toMatchObject([
    { isError: false, result: { items: [{ id: own.body.id }], nextCursor: null } },
    { isError: false, result: { items: [] } },
    { isError: false, result: { id: own.body.id, project: null } },
    denied,
  ]);
});

it('委派创建问答和设计时省略项目使用本子会话的隔离检出，明确指定其他项目仍被拒绝', async () => {
  const question = '当前项目的文档是什么？';
  t.fake.enqueue(
    script().callTool('submit_answer', {
      answer: '见 [1]',
      citations: [{ type: 'file', path: 'README.md', start_line: 1, end_line: 1 }],
    }),
    { agent: 'aw-researcher' },
  );
  const { id, calls, cards } = await delegate(
    script()
      .callDeferredTool('knowledge_ask', { projectId: other, question })
      .callDeferredTool('designs_create', { projectId: other })
      .callDeferredTool('designs_create', {})
      .callDeferredTool('knowledge_ask', { question }),
  );
  const workspace = t.app.services.assistant.get(id).workspace;
  if (!workspace) throw new Error('Missing delegated checkout');
  expect(workspace.id).not.toBe(t.app.services.assistant.get(parent).workspace?.id);
  expect(
    calls.filter((call) => call.requestedName === 'knowledge_ask' || call.requestedName === 'designs_create'),
  ).toMatchObject([
    { isError: true, result: { code: ErrorCode.ValidationFailed } },
    denied,
    { isError: false, result: { status: 'needs_confirmation' } },
    { isError: false, result: { status: 'researching' } },
  ]);
  expect((await t.call(listKnowledgeOp, { projectId: other })).body.items).toEqual([]);
  const mine = (await t.call(listKnowledgeOp, { projectId })).body.items;
  expect(mine).toHaveLength(1);
  const thread = mine[0];
  if (!thread) throw new Error('Missing delegated question');
  expect((await t.call(getKnowledgeOp, { id: thread.id })).body).toMatchObject({
    workspaceId: workspace.id,
    turns: [{ question, answer: '见 [1]' }],
  });
  expect(cards).toMatchObject([{ gitTarget: { projectId, workspaceId: workspace.id } }]);
  const [card] = cards;
  if (!card) throw new Error('Missing delegated design confirmation');
  expect((await t.call(confirmAssistantCallOp, { id: card.id })).body.result).toMatchObject({
    ok: true,
    output: { projectId, workspaceId: workspace.id },
  });
});

it('P4 项目委派看不到跨项目工作志，主会话仍可按需读写个人工作台', async () => {
  const date = '2026-03-12';
  const content = '个人记录 MAIN-3431';
  const write = await runDeferredTool(t, parent, 'workbench_appendJournal', { date, content });
  expect(write.isError).toBe(false);
  const seeded = (await t.call(getWorkbenchDayOp, { date })).body.journal;
  expect(seeded.content).toContain(content);
  const main = await runDeferredTool(t, parent, 'workbench_getDay', { date });
  expect(main).toMatchObject({ isError: false, body: { journal: seeded } });
  const { calls, cards } = await delegate(
    script()
      .callAppTool(MCP_APP_TOOLS, { action: 'search', query: 'workbench_getDay' })
      .callAppTool(MCP_APP_TOOLS, { action: 'describe', query: 'aw-workbench' })
      .callDeferredTool('workbench_getDay', { date })
      .callDeferredTool('workbench_appendJournal', { date, content: 'child' }),
  );
  const unavailable = { isError: true, result: { code: ErrorCode.McpToolNotAllowed } };
  expect(calls).toMatchObject([{ isError: false, result: { items: [] } }, unavailable, unavailable, unavailable]);
  expect(JSON.stringify(calls)).not.toContain(content);
  expect(cards).toEqual([]);
  expect((await t.call(getWorkbenchDayOp, { date })).body.journal).toEqual(seeded);
});

it('P4 下级结束后仍按项目范围显示和手选方法，主会话保留个人工作台', async () => {
  const { id } = await delegate(script());
  const child = (await t.call(getConversationOp, { id })).body;
  const all = (await t.call(listConversationsOp, {})).body.items;
  const listed = all.find((entry) => entry.id === id);
  const main = all.find((entry) => entry.id === parent);
  expect(child.delegationActive).toBe(false);
  expect(main?.agent?.builtinSkillNames).toContain(SkillName.Workbench);
  expect(child.agent?.builtinSkillNames).toContain(SkillName.AssistantCharts);
  expect(child.agent?.builtinSkillNames).not.toContain(SkillName.Workbench);
  expect(listed?.agent?.builtinSkillNames).toEqual(child.agent?.builtinSkillNames);
  const send = (target: string, skillIds: string[]) =>
    t.call(sendAssistantMessageOp, {
      id: target,
      text: '说明选中的方法',
      context: { page: AssistantPage.Home, params: {} },
      skillIds,
    });
  const chart = builtinSkillId(SkillName.AssistantCharts);
  const personal = builtinSkillId(SkillName.Workbench);
  const before = t.fake.prompts.length;
  const blocked = await send(id, [chart, personal]);
  expect(blocked.body).toMatchObject({ error: { code: ErrorCode.SkillAssistantDisabled } });
  expect(t.fake.prompts).toHaveLength(before);
  t.fake.enqueue(script().text('流程图'));
  expect((await send(id, [chart])).status).toBe(200);
  await t.fake.settled();
  expect(t.fake.prompts.at(-1)?.system).toContain('show_flowchart');
  t.fake.enqueue(script().text('工作志'));
  expect((await send(parent, [personal])).status).toBe(200);
  await t.fake.settled();
  expect(t.fake.prompts.at(-1)?.system).toContain('workbench_getDay');
});
