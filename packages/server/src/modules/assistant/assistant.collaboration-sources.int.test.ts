import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  ASSISTANT_CONVERSATIONS_DIR,
  ASSISTANT_DIR,
  AssistantPage,
  AssistantToolName,
  abortAssistantOp,
  askFromConversationOp,
  askKnowledgeOp,
  collaborationSourceOp,
  confirmAssistantCallOp,
  createConversationOp,
  createDeckFromConversationOp,
  DeliveryStrategy,
  deleteConversationOp,
  deleteDeckOp,
  deleteSlideOp,
  deliverTaskOp,
  EntityKind,
  ErrorCode,
  getDeckOp,
  getKnowledgeOp,
  listCollaborationsOp,
  listConfirmationsOp,
  listSessionTimersOp,
  MCP_ASSISTANT_TOOL_PREFIX,
  ServerEventType,
  sendAssistantMessageOp,
  stopDeckOp,
  TranscriptEntryKind,
  updateOutlineOp,
  updateSettingsOp,
  upsertWorkbenchTodoOp,
  type WorkReference,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { runDeferredTool } from '../../../test/helpers/assistant-tools.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject, taskInReview, workflowId } from '../../../test/helpers/tasks.ts';

let t: TestApp;
let id: string;
let projectId: string;
beforeEach(async () => {
  t = await createTestApp();
  projectId = (await addProject(t)).project.id;
  id = (await t.call(createConversationOp, {})).body.id;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await t.close();
});
const list = async () => (await t.call(listCollaborationsOp, { id })).body.items;

it('首次在会话点创建，使用真实实体记录定位，归属跨页恢复，删除来源不删除工作', async () => {
  expect(await list()).toEqual([]);
  t.fake.enqueue(script().hang(), { agent: 'aw-slides' });
  t.fake.enqueue(script().hang(), { agent: 'aw-researcher' });
  const deck = await t.call(createDeckFromConversationOp, {
    source: { id },
    deck: { brief: '协作核对', materials: [{ kind: 'text', content: '资料' }] },
  });
  expect(deck.status).toBe(201);
  const knowledge = await t.call(askFromConversationOp, {
    source: { id },
    question: { projectId, question: '协作中如何核对？' },
  });
  expect(knowledge.status).toBe(201);
  const refs = t.app.services.assistant.history(id).entries.filter((e) => e.kind === TranscriptEntryKind.EntityRef);
  expect(refs).toHaveLength(2);
  const items = await list();
  expect(items).toHaveLength(2);
  for (const item of items) {
    expect(item.conversationId).toBe(id);
    expect(refs).toContainEqual(
      expect.objectContaining({ seq: item.seq, data: expect.objectContaining({ id: item.id, kind: item.kind }) }),
    );
  }
  expect((await t.call(listCollaborationsOp, { query: '协作' })).body.items).toHaveLength(2);
  expect((await t.call(deleteConversationOp, { id })).status).toBe(204);
  for (const { kind, id: entityId, seq } of items) {
    if (kind === 'delegation' || kind === 'specialist') throw new Error('Expected an entity');
    expect((await t.call(collaborationSourceOp, { kind, id: entityId })).body.source).toEqual({
      conversationId: id,
      seq,
      available: false,
    });
  }
});

const deckForm = { brief: '版本说明', materials: [{ kind: 'text' as const, content: '说明' }] };
function pauseModelStart() {
  const release = Promise.withResolvers<void>();
  const start = t.fake.createSession.bind(t.fake);
  vi.spyOn(t.fake, 'createSession').mockImplementationOnce(async (input) => {
    await release.promise;
    return start(input);
  });
  t.fake.enqueue(script().hang());
  return release.resolve;
}

it.each([EntityKind.Deck, EntityKind.KnowledgeConversation])(
  '创建 %s 已提交，等待模型启动时删除来源仍返回真实对象和已失效的来源',
  async (kind) => {
    const release = pauseModelStart();
    const started = waitForEvent(
      t.app.events,
      kind === EntityKind.Deck ? ServerEventType.DeckUpdated : ServerEventType.KnowledgeUpdated,
    );
    const creating =
      kind === EntityKind.Deck
        ? t.call(createDeckFromConversationOp, { source: { id }, deck: deckForm })
        : t.call(askFromConversationOp, { source: { id }, question: { projectId, question: '项目设计' } });
    const event = await started;
    const entityId = 'deckId' in event ? event.deckId : event.conversationId;
    const deletion = await t.call(deleteConversationOp, { id });
    release();
    expect(deletion.status).toBe(204);
    expect(await creating).toMatchObject({ status: 201, body: { id: entityId } });
    const entity =
      kind === EntityKind.Deck
        ? await t.call(getDeckOp, { id: entityId })
        : await t.call(getKnowledgeOp, { id: entityId });
    expect(entity.body.id).toBe(entityId);
    expect((await t.call(collaborationSourceOp, { kind, id: entityId })).body.source).toEqual({
      conversationId: id,
      available: false,
      seq: 1,
    });
  },
);

it('助手确认后文稿已经提交，等待生成时删除原对话仍收到已创建的文稿 ID', async () => {
  t.fake.enqueue(script().callDeferredTool('decks_create', deckForm).text('请确认'));
  const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
  await t.call(sendAssistantMessageOp, { id, text: '制作版本说明', context: { page: AssistantPage.Home, params: {} } });
  await idle;
  const original = t.app.services.assistant.history(id).entries.find((e) => e.kind === TranscriptEntryKind.UserMessage);
  if (!original) throw new Error('Missing message');
  const [pending] = (await t.call(listConfirmationsOp, { id })).body.items;
  if (!pending) throw new Error('Missing confirmation');
  const release = pauseModelStart();
  const started = waitForEvent(t.app.events, ServerEventType.DeckUpdated);
  const confirming = t.call(confirmAssistantCallOp, { id: pending.id });
  const { deckId } = await started;
  const deletion = await t.call(deleteConversationOp, { id });
  release();
  expect(deletion.status).toBe(204);
  expect(await confirming).toMatchObject({ status: 200, body: { result: { ok: true, output: { id: deckId } } } });
  expect((await t.call(collaborationSourceOp, { kind: EntityKind.Deck, id: deckId })).body.source).toEqual({
    conversationId: id,
    available: false,
    seq: original.seq,
  });
});

it('未查过协作就删除来源仍保存业务归属；失败创建不留卡', async () => {
  const rejected = await t.call(createDeckFromConversationOp, { source: { id, seq: 42 }, deck: deckForm });
  expect(rejected.status).toBe(409);
  expect(t.app.services.assistant.history(id).entries).toEqual([]);
  t.fake.enqueue(script().hang(), { agent: 'aw-slides' });
  const deck = await t.call(createDeckFromConversationOp, { source: { id }, deck: deckForm });
  expect((await t.call(deleteConversationOp, { id })).status).toBe(204);
  expect((await t.call(collaborationSourceOp, { kind: EntityKind.Deck, id: deck.body.id })).body.source).toMatchObject({
    conversationId: id,
    available: false,
    seq: 1,
  });
  expect((await t.call(getDeckOp, { id: deck.body.id })).status).toBe(200);
});

it('旧版 JSONL 只认实体卡和完整成功回执，跨历史页及重启可定位，浏览、追问和残缺回执均不认领', async () => {
  t.fake.enqueue(script().hang(), { agent: 'aw-researcher' });
  const question = (await t.call(askKnowledgeOp, { projectId, question: '旧讨论问题' })).body;
  const other = (await t.call(createConversationOp, {})).body.id;
  const old = join(t.dataDir, ASSISTANT_DIR, ASSISTANT_CONVERSATIONS_DIR);
  const { dataDir } = t;
  await t.close();
  const entity = {
    kind: TranscriptEntryKind.EntityRef,
    data: { id: question.id, kind: EntityKind.KnowledgeConversation, title: question.title },
  };
  const result = (name: string, output: string) => ({
    kind: TranscriptEntryKind.ToolResult,
    data: { callId: 'history_1', tool: MCP_ASSISTANT_TOOL_PREFIX + name, status: 'completed', output },
  });
  const receipt = JSON.stringify({
    status: 'researching',
    knowledge_conversation_id: question.id,
    instruction: '详情',
  });
  const writeHistory = (chat: string, rows: object[]) =>
    writeFile(
      join(old, chat + '.jsonl'),
      rows.map((entry, i) => JSON.stringify({ ...entry, seq: i + 1, ts: Date.now() }) + '\n').join(''),
    );
  await mkdir(old, { recursive: true });
  await writeHistory(other, [
    entity,
    result('knowledge_ask', receipt.slice(0, -1)),
    result('knowledge_followUp', receipt),
    result('knowledge_get', JSON.stringify(question)),
  ]);
  await writeHistory(id, [
    entity,
    result('knowledge_ask', JSON.stringify({ knowledge_conversation_id: question.id, status: 'researching' })),
    ...Array.from({ length: 12 }, (_, n) => ({ kind: TranscriptEntryKind.UserMessage, data: { text: '下一轮' + n } })),
  ]);
  t = await createTestApp({ dataDir });
  expect((await t.call(listCollaborationsOp, { id: other })).body.items).toEqual([]);
  expect(t.app.services.assistant.history(id).entries.some((e) => e.kind === TranscriptEntryKind.EntityRef)).toBe(
    false,
  );
  expect(await list()).toMatchObject([{ id: question.id, conversationId: id, seq: 1 }]);
  await t.close();
  t = await createTestApp({ dataDir });
  expect((await t.call(listCollaborationsOp, { query: '旧讨论' })).body.items).toMatchObject([
    { id: question.id, conversationId: id, seq: 1 },
  ]);
});

it('指定消息定位优于创建位置，独立删除 PPT 移除有效协作，历史记录仍可读', async () => {
  await t.call(sendAssistantMessageOp, { id, text: '请准备汇报', context: { page: AssistantPage.Home, params: {} } });
  await t.fake.settled();
  const original = t.app.services.assistant.history(id).entries.find((e) => e.kind === TranscriptEntryKind.UserMessage);
  if (!original) throw new Error('Missing message');
  t.fake.enqueue(script().hang(), { agent: 'aw-slides' });
  const { body: deck } = await t.call(createDeckFromConversationOp, {
    source: { id, seq: original.seq },
    deck: deckForm,
  });
  expect(await list()).toMatchObject([{ id: deck.id, seq: original.seq, kind: EntityKind.Deck }]);
  await t.call(stopDeckOp, { id: deck.id });
  expect((await t.call(deleteDeckOp, { id: deck.id })).status).toBe(204);
  expect(await list()).toEqual([]);
  expect(t.app.services.assistant.history(id).entries).toContainEqual(
    expect.objectContaining({ kind: TranscriptEntryKind.EntityRef, data: expect.objectContaining({ id: deck.id }) }),
  );
});

it('主助手同一轮发起问答、PPT 和任务，另发消息再确认仍定位原问题', async () => {
  const submit = async (text: string) => {
    const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
    const answer = await t.call(sendAssistantMessageOp, {
      id,
      text,
      context: { page: AssistantPage.Home, params: {} },
    });
    expect(answer.status).toBe(200);
    await idle;
  };
  t.fake.enqueue(script().hang(), { agent: 'aw-researcher' });
  t.fake.enqueue(script().hang(), { agent: 'aw-slides' });
  t.fake.enqueue(
    script()
      .callDeferredTool('knowledge_ask', { projectId, question: '说明新版差异' })
      .callDeferredTool('decks_create', deckForm)
      .callDeferredTool('tasks_create', {
        projectId,
        workflowId: await workflowId(t, 'bugfix'),
        requirement: '核验差异',
        start: false,
      })
      .text('请核对申请'),
  );
  await submit('列出差异，整理汇报并创建核验任务');
  const original = t.app.services.assistant.history(id).entries.find((e) => e.kind === TranscriptEntryKind.UserMessage);
  const pending = (await t.call(listConfirmationsOp, { id })).body.items;
  expect(pending).toHaveLength(2);
  for (let i = 0; i < 10; i++) await submit('另外核对一个日期' + i);
  for (const c of pending) expect((await t.call(confirmAssistantCallOp, { id: c.id })).body.result?.ok).toBe(true);
  const items = await list();
  expect(items.map((i) => i.kind).sort()).toEqual([EntityKind.Deck, EntityKind.KnowledgeConversation, EntityKind.Task]);
  expect(items.map((i) => i.seq)).toEqual([original?.seq, original?.seq, original?.seq]);
});

it('历史专员调用跨页与重启仍按每次调用显示，排除普通工具和其他会话，不返回参数或原文', async () => {
  const { dataDir } = t;
  const other = (await t.call(createConversationOp, {})).body.id;
  const dir = join(dataDir, ASSISTANT_DIR, ASSISTANT_CONVERSATIONS_DIR);
  await t.close();
  const call = (tool: string, callId: string) => ({
    kind: TranscriptEntryKind.ToolCall,
    data: { tool: MCP_ASSISTANT_TOOL_PREFIX + tool, callId, input: { question: 'private-question' } },
  });
  const result = (tool: string, callId: string, status: string) => ({
    kind: TranscriptEntryKind.ToolResult,
    data: { tool: MCP_ASSISTANT_TOOL_PREFIX + tool, callId, status, output: 'private-result' },
  });
  const entries = [
    call('analyze_image', 'photo'),
    call('process_document', 'report'),
    result('process_document', 'report', 'error'),
    result('analyze_image', 'photo', 'completed'),
    call('investigate_database', 'query'),
    call('read_attachment', 'read'),
    ...Array.from({ length: 12 }, () => ({ kind: TranscriptEntryKind.UserMessage, data: { text: '下一轮' } })),
  ];
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, id + '.jsonl'),
    entries.map((e, i) => JSON.stringify({ ...e, seq: i + 1, ts: i }) + '\n').join(''),
  );
  for (let i = 0; i < 2; i++) {
    t = await createTestApp({ dataDir });
    const work = await list();
    expect(work).toMatchObject([
      { kind: 'specialist', title: '数据库分析员', status: 'aborted', seq: 5 },
      { kind: 'specialist', title: '图像处理员', status: 'completed', seq: 1 },
      { kind: 'specialist', title: '文档处理员', status: 'failed', seq: 2 },
    ]);
    expect(JSON.stringify(work)).not.toContain('private-');
    expect((await t.call(listCollaborationsOp, { id: other })).body.items).toEqual([]);
    if (i === 0) await t.close();
  }
});

async function outline() {
  const done = waitForEvent(
    t.app.events,
    ServerEventType.AttemptUpdated,
    (d) => d.attempt.kind.startsWith('deck_') && d.attempt.status === 'succeeded',
  );
  t.fake.enqueue(
    script().callTool('submit_outline', {
      title: '退款上线汇报',
      understanding: { audience: '团队', duration: '5 分钟', assumptions: [] },
      slides: [
        { layout: 'cover', title: '未引用的封面材料', points: ['上线'] },
        { layout: 'bullets', title: '部分退款默认启用', points: ['验证开关'] },
      ],
    }),
    { agent: 'aw-slides' },
  );
  const made = await t.call(createDeckFromConversationOp, { source: { id }, deck: deckForm });
  expect(made.status).toBe(201);
  await done;
  await t.fake.settled();
  return (await t.call(getDeckOp, { id: made.body.id })).body;
}

it('发送前按会话和位置核实引用，只给模型所选原页，历史中仅保存定位', async () => {
  const deck = await outline();
  const page = deck.slides[1];
  if (!page) throw new Error('Missing page');
  const ref = { kind: EntityKind.Deck, id: deck.id, slideId: page.id };
  const submit = (workRefs: WorkReference[], conversation = id) =>
    t.call(sendAssistantMessageOp, {
      id: conversation,
      text: '这一页怎么写的？',
      context: { page: AssistantPage.Home, params: {} },
      workRefs,
    });
  const other = (await t.call(createConversationOp, {})).body.id;
  const before = t.fake.prompts.length;
  expect((await submit([ref], other)).body).toMatchObject({ error: { code: ErrorCode.DeckNotFound } });
  expect((await submit([{ ...ref, slideId: 'missing' }])).body).toMatchObject({
    error: { code: ErrorCode.DeckSlideNotFound },
  });
  expect((await submit([{ ...ref, content: '伪造原文' } as WorkReference])).status).toBe(400);
  expect((await submit([{ kind: 'delegation', id: other }])).body).toMatchObject({
    error: { code: ErrorCode.AssistantDelegationMissing },
  });
  expect(t.fake.prompts).toHaveLength(before);
  expect(t.app.services.assistant.history(other).entries).toHaveLength(0);
  const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
  expect((await submit([ref])).status).toBe(200);
  await idle;
  const input = t.fake.prompts.at(-1)?.text;
  expect(input).toContain(`/ppt/${deck.id}?slide=${page.id}`);
  expect(input).toContain('部分退款默认启用');
  expect(input).not.toContain('未引用的封面材料');
  const sent = t.app.services.assistant.history(id).entries.find((e) => e.kind === TranscriptEntryKind.UserMessage);
  expect(sent?.data).toEqual({ text: '这一页怎么写的？', workRefs: [ref] });
});

it.each([true, false])('排队时重读原页，换页后保留发言且不关联同条待办 · 保留原 ID %s', async (keep) => {
  const deck = await outline();
  const [cover, slide] = deck.slides;
  if (!cover || !slide) throw new Error('Missing slides');
  const todo = (await t.call(upsertWorkbenchTodoOp, { title: '检查开关', projectId: null, linkedConversationId: null }))
    .body;
  const busy = (await t.call(createConversationOp, {})).body.id;
  const context = { page: AssistantPage.Home, params: {} };
  await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1 });
  t.fake.enqueue(script().hang());
  expect((await t.call(sendAssistantMessageOp, { id: busy, text: '占位', context })).status).toBe(200);
  const workRefs: WorkReference[] = [
    { kind: EntityKind.Deck, id: deck.id, slideId: slide.id },
    { kind: 'todo', id: todo.id },
  ];
  const text = '核对原页';
  const queued = await t.call(sendAssistantMessageOp, { id, text, context, workRefs });
  expect(queued.status, queued.raw.body).toBe(200);
  expect(queued.body.queuePosition).toBe(1);
  const offset = t.fake.prompts.length;
  const changed = await t.call(updateOutlineOp, {
    id: deck.id,
    slides: [
      { id: cover.id, layout: cover.layout, title: cover.title, points: [] },
      { ...(keep && { id: slide.id }), layout: slide.layout, title: '部分退款默认关闭', points: [] },
    ],
  });
  expect(changed.status).toBe(200);
  const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
  await t.call(abortAssistantOp, { id: busy });
  await idle;
  const messages = t.fake.prompts.slice(offset);
  expect(t.app.services.workbench.getTodo(todo.id)?.linkedConversationId).toBe(keep ? id : null);
  if (keep) {
    expect(messages).toHaveLength(1);
    expect(messages[0]?.text).toContain('部分退款默认关闭');
    expect(messages[0]?.text).not.toContain('部分退款默认启用');
  } else {
    expect(messages).toEqual([]);
    expect(t.app.services.assistant.history(id).entries.slice(-2)).toMatchObject([
      { kind: TranscriptEntryKind.UserMessage, data: { text, workRefs } },
      { kind: TranscriptEntryKind.Error, data: { code: ErrorCode.DeckSlideNotFound } },
    ]);
  }
});

it('离线待发期间目标页被删除，撤回接续并暂停，重连不再唤醒', async () => {
  const deck = await outline();
  const slide = deck.slides[1];
  if (!slide) throw new Error('Missing target');
  const task = await taskInReview(t, projectId, { 'refund.ts': 'export const fee=1;' });
  const waiting = await runDeferredTool(
    t,
    id,
    AssistantToolName.SessionWaitFor,
    { delivery: { taskId: task.id }, target: { deckId: deck.id, slideId: slide.id }, instruction: '更新上线汇报' },
    { text: '等修复交付后更新上线汇报' },
  );
  expect(waiting.isError).toBe(false);
  const before = t.fake.prompts.length;
  t.fake.crash();
  const items = async () => (await t.call(listSessionTimersOp, { conversationId: id })).body.conditions;
  expect((await t.call(deliverTaskOp, { id: task.id, strategy: DeliveryStrategy.Squash })).status).toBe(200);
  expect(await items()).toMatchObject([{ status: 'pending', queued: true }]);
  expect((await t.call(deleteSlideOp, { id: deck.id, slideId: slide.id })).status).toBe(200);
  expect(await items()).toMatchObject([{ status: 'paused', reason: 'unavailable', queued: false }]);
  t.fake.reconnect();
  await t.app.services.assistant.flush(id);
  await t.fake.settled();
  expect(t.fake.prompts).toHaveLength(before);
});
