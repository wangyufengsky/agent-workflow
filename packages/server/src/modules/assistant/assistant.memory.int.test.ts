import { cp, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  type AssistantPageRef,
  cancelAssistantCallOp,
  confirmAssistantCallOp,
  createAssistantMemoryOp,
  createConversationOp,
  deleteAssistantMemoryOp,
  deleteConversationOp,
  deleteProjectOp,
  ErrorCode,
  getConversationOp,
  listAssistantMemoriesOp,
  listConfirmationsOp,
  sendAssistantMessageOp,
  setConversationPermissionModeOp,
  updateAssistantMemoryOp,
} from '@aw/shared';
import { afterEach, expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { runDeferredTool } from '../../../test/helpers/assistant-tools.ts';
import { createFakeClock } from '../../../test/helpers/clock.ts';
import { connectMcp } from '../../../test/helpers/mcp.ts';
import { addProject, workflowId } from '../../../test/helpers/tasks.ts';
import { openDatabase } from '../../core/db/database.ts';

let app: TestApp | undefined;
afterEach(() => app?.close());

const HOME: AssistantPageRef = { page: 'home', params: {} };
const projectPage = (projectId: string): AssistantPageRef => ({ page: 'project', params: { projectId } });

async function say(t: TestApp, id: string, text: string, context = HOME) {
  expect((await t.call(sendAssistantMessageOp, { id, text, context })).status).toBe(200);
  await t.fake.settled();
  const prompt = t.fake.prompts.at(-1);
  if (prompt === undefined) throw new Error('Expected assistant prompt');
  return prompt;
}

it('两轮 FTS5 子串命中不同的四条记忆，跨日时间、页面和召回只追加到当前用户消息', async () => {
  const clock = createFakeClock(Date.UTC(2026, 11, 26, 15, 59, 59));
  app = await createTestApp({ clock, timeZone: 'Asia/Shanghai' });
  const { project } = await addProject(app);
  for (const prefix of ['amber', 'indigo'])
    for (let i = 0; i < 4; i++)
      await app.call(createAssistantMemoryOp, { content: `saved${prefix}example${i}`, projectId: null });
  const {
    body: { id },
  } = await app.call(createConversationOp, {});
  const first = await say(app, id, 'amber');
  clock.advance(2000);
  const second = await say(app, id, 'indigo', projectPage(project.id));
  expect(first.sessionId).toBe(second.sessionId);
  expect(first.system).toBe(second.system);
  expect(first.system).not.toMatch(/savedamber|savedindigo|The user is on:|Source: user|time zone/);
  expect(first.text).toContain('2026-12-26T23:59:59+08:00');
  expect(second.text).toContain('2026-12-27T00:00:01+08:00');
  expect(first.text).toMatch(/^amber\n\n<turn_context>.*reference data.*no permissions/is);
  expect(second.text).toMatch(/^indigo\n\n<turn_context>.*The user is on:.*<\/turn_context>$/s);
  for (let i = 0; i < 4; i++) {
    expect(first.text).toContain(`savedamberexample${i}`);
    expect(second.text).toContain(`savedindigoexample${i}`);
  }
  expect(first.text).not.toContain('savedindigo');
  expect(second.text).not.toContain('savedamber');
});

it('项目提议需要逐条确认，保存范围取自会话而非当前页面，只有应用助手可以提议', async () => {
  app = await createTestApp();
  const t = app;
  const { project: a } = await addProject(t);
  const { project: b } = await addProject(t);
  const source = (await t.call(createConversationOp, { projectId: a.id })).body;
  const prompt = await say(t, source.id, '记住，客户验收文档用中文', projectPage(b.id));
  expect(prompt.text).toContain(`Session project: Project "${a.name}" (project id ${a.id}).`);
  expect(prompt.text).toContain(`The user is on: the page of project "${b.name}"`);
  const inProject = (name: string, input: Record<string, unknown>) =>
    runDeferredTool(t, source.id, name, input, { context: projectPage(b.id) });
  const execution = await connectMcp(t.mcpUrl, t.app.mcpToken);
  const args = { scope: 'project', content: '客户验收文档用中文' };
  try {
    expect((await execution.listTools()).tools.map((tool) => tool.name)).not.toContain('memory_create');
    const workflow = await workflowId(t, 'bugfix');
    const taskArgs = {
      workflowId: workflow,
      requirement: '文档封面更新',
      start: false,
    };
    const refused = await inProject('tasks_create', { ...taskArgs, projectId: b.id });
    expect(refused.body).toMatchObject({ code: ErrorCode.ValidationFailed });
    expect((await inProject('memory_create', { ...args, projectId: b.id })).body).toMatchObject({
      code: ErrorCode.ValidationFailed,
    });
    expect((await inProject('memory_create', args)).body).toMatchObject({ status: 'needs_confirmation' });
    const [draft] = (await t.call(listConfirmationsOp, { id: source.id })).body.items;
    if (draft === undefined) throw new Error('Expected proposal');
    expect(draft).toMatchObject({ risk: 'critical', input: { projectId: a.id, content: args.content } });
    expect((await t.call(listAssistantMemoriesOp, {})).body.items).toEqual([]);
    expect((await t.call(confirmAssistantCallOp, { id: draft.id, alwaysAllow: true })).status).toBe(400);
    expect((await t.call(cancelAssistantCallOp, { id: draft.id })).body.status).toBe('cancelled');
    await t.fake.settled();
    expect((await t.call(listAssistantMemoriesOp, {})).body.items).toEqual([]);

    await inProject('memory_create', args);
    const next = (await t.call(listConfirmationsOp, { id: source.id })).body.items.find(
      (card) => card.status === 'pending',
    );
    if (next === undefined) throw new Error('Expected second proposal');
    const confirmed = await t.call(confirmAssistantCallOp, { id: next.id });
    expect(confirmed.body.result).toMatchObject({
      ok: true,
      output: { projectId: a.id, sourceConversationId: source.id },
    });
    await t.fake.settled();
    expect((await t.call(confirmAssistantCallOp, { id: next.id })).status).toBe(409);
    expect((await t.call(listAssistantMemoriesOp, {})).body.items).toEqual([
      expect.objectContaining({ projectId: a.id, content: args.content, sourceConversationId: source.id }),
    ]);

    const general = (await t.call(createConversationOp, {})).body;
    const generalTurn = { text: '帮我记住这个项目的约定', context: projectPage(a.id) };
    expect((await runDeferredTool(t, general.id, 'memory_create', args, generalTurn)).body).toMatchObject({
      code: ErrorCode.ValidationFailed,
    });
    expect((await t.call(listConfirmationsOp, { id: general.id })).body.items).toEqual([]);
    await t.call(setConversationPermissionModeOp, { id: general.id, permissionMode: 'full' });
    const saved = await runDeferredTool(t, general.id, 'memory_create', { ...args, scope: 'personal' }, generalTurn);
    expect(saved.body).toMatchObject({ projectId: null, content: args.content, sourceConversationId: general.id });
    expect((await t.call(listConfirmationsOp, { id: general.id })).body.items).toEqual([]);

    expect((await t.call(deleteConversationOp, { id: source.id })).status).toBe(204);
    expect((await t.call(listAssistantMemoriesOp, {})).body.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sourceConversationId: null, content: args.content }),
        expect.objectContaining({ sourceConversationId: general.id, content: args.content }),
      ]),
    );
  } finally {
    await execution.close();
  }
});

it('重启后新对话按项目召回，通用对话只读个人记忆，修改和删除影响下一次召回', async () => {
  app = await createTestApp();
  const { project: a } = await addProject(app);
  const { project: b } = await addProject(app);
  const personal = '进度汇报先写结论';
  const first = '合同交付使用靛蓝模板';
  const revised = '合同交付使用青色模板';
  const other = '进度报告使用橙色模板';
  await app.call(createAssistantMemoryOp, { content: personal, projectId: null });
  const { body: memory } = await app.call(createAssistantMemoryOp, { content: first, projectId: a.id });
  await app.call(createAssistantMemoryOp, { content: other, projectId: b.id });
  const { dataDir } = app;
  await app.close();
  app = await createTestApp({ dataDir });

  const aChat = (await app.call(createConversationOp, { projectId: a.id })).body;
  const bChat = (await app.call(createConversationOp, { projectId: b.id })).body;
  const general = (await app.call(createConversationOp, {})).body;
  expect(aChat.projectId).toBe(a.id);
  const aFirst = await say(app, aChat.id, '这次交付用什么模板？', projectPage(b.id));
  expect(aFirst.text).toContain(JSON.stringify({ personal: [personal], project: [first] }));
  const bFirst = await say(app, bChat.id, '这次交付用什么模板？', projectPage(a.id));
  expect(bFirst.text).toContain(JSON.stringify({ personal: [personal], project: [other] }));
  const generalFirst = await say(app, general.id, '这次交付用什么模板？', projectPage(a.id));
  expect(generalFirst.text).toContain(JSON.stringify({ personal: [personal], project: [] }));

  expect((await app.call(updateAssistantMemoryOp, { id: memory.id, content: revised })).body.content).toBe(revised);
  const afterEdit = await say(app, aChat.id, '你记得什么？');
  expect(afterEdit.text).toContain(JSON.stringify({ personal: [personal], project: [revised] }));
  expect((await app.call(deleteAssistantMemoryOp, { id: memory.id })).status).toBe(204);
  const afterDelete = await say(app, aChat.id, '再讲一下');
  expect(afterDelete.text).toContain(JSON.stringify({ personal: [personal], project: [] }));

  expect((await app.call(deleteProjectOp, { id: b.id })).status).toBe(204);
  expect((await app.call(getConversationOp, { id: bChat.id })).body.projectId).toBe(b.id);
  expect((await app.call(listAssistantMemoriesOp, {})).body.items.map((item) => item.content)).toEqual([personal]);
  const deleted = await say(app, bChat.id, '这个项目呢？', projectPage(a.id));
  expect(deleted.text).toContain('Deleted project (project id');
  expect((await app.call(createConversationOp, { projectId: b.id })).status).toBe(404);
});

it('从上一版迁移时，既有助手对话仍能读取并保留为通用对话', async () => {
  const oldMigrations = await mkdtemp(join(tmpdir(), 'aw-before-memory-'));
  await cp(fileURLToPath(new URL('../../../migrations/', import.meta.url)), oldMigrations, { recursive: true });
  const journalFile = join(oldMigrations, 'meta', '_journal.json');
  const journal: { entries: { idx: number }[] } = JSON.parse(await readFile(journalFile, 'utf8'));
  journal.entries = journal.entries.filter(({ idx }) => idx < 43);
  await writeFile(journalFile, JSON.stringify(journal));

  const dataDir = await mkdtemp(join(tmpdir(), 'aw-memory-upgrade-'));
  const file = join(dataDir, 'app.db');
  openDatabase(file, oldMigrations).close();
  // 模拟启用记忆之前的通用对话。
  const raw = new DatabaseSync(file);
  try {
    raw
      .prepare(
        'INSERT INTO assistant_conversations (id, title, isolated, created_at, updated_at) VALUES (?, ?, 1, 1, 1)',
      )
      .run('old-conversation', '升级前的对话');
  } finally {
    raw.close();
  }
  app = await createTestApp({ dataDir });
  expect((await app.call(getConversationOp, { id: 'old-conversation' })).body).toMatchObject({
    title: '升级前的对话',
    projectId: null,
  });
  expect((await say(app, 'old-conversation', '继续讨论')).text).toContain('General conversation (no bound project).');
});

it('本轮记忆只来自当前范围，空结果明确告知模型且不带入其他项目的内容', async () => {
  app = await createTestApp();
  const { project: a } = await addProject(app);
  const { project: b } = await addProject(app);
  const code = 'insulated-memory-label';
  await app.call(createAssistantMemoryOp, { content: code, projectId: b.id });
  const { body: chat } = await app.call(createConversationOp, { projectId: a.id });
  const empty = await say(app, chat.id, '只用已保存的助手记忆。', projectPage(b.id));
  expect(empty.text).toContain('No saved assistant memories in this scope');
  expect(empty.text).not.toContain(code);
  await app.call(createAssistantMemoryOp, { content: 'current-only', projectId: a.id });
  const updated = await say(app, chat.id, '当前项目代号？');
  expect(updated.text).toContain('current-only');
  expect(updated.system).toBe(empty.system);
  expect(updated.system).not.toContain('current-only');
  expect(updated.text).not.toContain(code);
  expect(updated.text).not.toContain('No saved assistant memories');
});
