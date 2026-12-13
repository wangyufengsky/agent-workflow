import { chmod, mkdir, readFile, rename, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  ASSISTANT_CONVERSATIONS_DIR,
  ASSISTANT_DIR,
  AssistantPage,
  askFromConversationOp,
  askKnowledgeOp,
  createConversationOp,
  createDeckFromConversationOp,
  DeckStatus,
  deleteDeckOp,
  EntityKind,
  ErrorCode,
  followUpKnowledgeOp,
  getDeckOp,
  getKnowledgeOp,
  getModelSlotsOp,
  KnowledgeTurnStatus,
  listCollaborationsOp,
  listDecksOp,
  listKnowledgeOp,
  reviseOutlineOp,
  ServerEventType,
  sendAssistantMessageOp,
  stopDeckOp,
  stopKnowledgeOp,
  TranscriptEntryKind,
  updateSettingsOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

let t: TestApp;
let id: string;
let projectId: string;
beforeEach(async () => {
  t = await createTestApp();
  projectId = (await addProject(t)).project.id;
  id = (await t.call(createConversationOp, {})).body.id;
});
afterEach(async () => {
  await t.close();
});
const list = async () => (await t.call(listCollaborationsOp, { id })).body.items;

const deckForm = { brief: '版本说明', materials: [{ kind: 'text' as const, content: '说明' }] };

function createWork(kind: typeof EntityKind.Deck | typeof EntityKind.KnowledgeConversation) {
  return kind === EntityKind.Deck
    ? t.call(createDeckFromConversationOp, { source: { id }, deck: deckForm })
    : t.call(askFromConversationOp, { source: { id }, question: { projectId, question: '来源故障' } });
}

async function seedMessage() {
  t.fake.enqueue(script().text('既有回复'));
  const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
  await t.call(sendAssistantMessageOp, { id, text: '既有消息', context: { page: AssistantPage.Home, params: {} } });
  await idle;
}

async function blockAppend(file: string) {
  // Windows 和 root 下文件权限不能稳定禁止追加；暂时用同名目录触发真实的文件系统错误。
  if (process.platform === 'win32' || process.getuid?.() === 0) {
    const saved = `${file}.original`;
    await rename(file, saved);
    await mkdir(file);
    return async () => {
      await rmdir(file);
      await rename(saved, file);
    };
  }
  await chmod(file, 0o400);
  return () => chmod(file, 0o600);
}

function countWork() {
  const db = new DatabaseSync(join(t.dataDir, 'app.db'), { readOnly: true });
  try {
    return db
      .prepare(`select
      (select count(*) from knowledge_conversations) as knowledge,
      (select count(*) from knowledge_turns) as turns,
      (select count(*) from decks) as decks,
      (select count(*) from deck_runs) as runs,
      (select count(*) from deck_materials) as materials,
      (select count(*) from assistant_collaboration_sources) as sources,
      (select count(*) from attempts) as attempts`)
      .get();
  } finally {
    db.close();
  }
}

it.each([EntityKind.KnowledgeConversation, EntityKind.Deck])(
  '来源不可追加时回滚 %s，重启后只按明确操作创建一次',
  async (kind) => {
    await seedMessage();
    const file = join(t.dataDir, ASSISTANT_DIR, ASSISTANT_CONVERSATIONS_DIR, `${id}.jsonl`);
    const original = await readFile(file, 'utf8');
    const before = countWork();
    expect(before).toEqual({ knowledge: 0, turns: 0, decks: 0, runs: 0, materials: 0, sources: 0, attempts: 0 });
    const sessions = t.fake.sessions.length;
    const slots = (await t.call(getModelSlotsOp, {})).body;
    const events: ServerEventType[] = [];
    const unsubscribe = t.app.events.subscribe((e) => events.push(e.type));
    const restore = await blockAppend(file);
    try {
      expect(await createWork(kind)).toMatchObject({
        status: 500,
        body: { error: { code: ErrorCode.AssistantSourceWriteFailed } },
      });
    } finally {
      unsubscribe();
      await restore();
    }
    expect(await readFile(file, 'utf8')).toEqual(original);
    expect(t.fake.sessions).toHaveLength(sessions);
    expect(t.fake.prompts).toHaveLength(1);
    expect(events).not.toContain(ServerEventType.AssistantTranscript);
    expect(events).not.toContain(ServerEventType.KnowledgeUpdated);
    expect(events).not.toContain(ServerEventType.DeckUpdated);
    expect(events).not.toContain(ServerEventType.AttemptUpdated);
    expect((await t.call(getModelSlotsOp, {})).body).toEqual(slots);
    expect(countWork()).toEqual(before);
    await restart();
    expect(countWork()).toEqual(before);
    expect(await t.call(listKnowledgeOp, {})).toMatchObject({ status: 200, body: { items: [] } });
    expect(await t.call(listDecksOp, {})).toMatchObject({ status: 200, body: { items: [] } });
    expect(await list()).toEqual([]);
    expect(t.fake.prompts).toHaveLength(0);

    t.fake.enqueue(script().hang());
    const result = await createWork(kind);
    expect(result.status).toBe(201);
    expect(t.fake.prompts).toHaveLength(1);
    const seq = original.trimEnd().split('\n').length + 1;
    expect(await list()).toMatchObject([{ kind, id: result.body.id, seq }]);
    const refs = t.app.services.assistant.history(id).entries.filter((e) => e.kind === TranscriptEntryKind.EntityRef);
    expect(refs).toMatchObject([{ seq, data: { kind, id: result.body.id } }]);
  },
);

it('唯一模型名额被占用时，来源写入失败也会撤销排队', async () => {
  await seedMessage();
  await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1 });
  t.fake.enqueue(script().hang(), { agent: 'aw-researcher' });
  const first = await t.call(askKnowledgeOp, { projectId, question: '已在研究' });
  const usage = async () => (await t.call(getModelSlotsOp, {})).body;
  expect(await usage()).toEqual({ inUse: 1, queued: 0, limit: 1 });
  const before = countWork();
  const restore = await blockAppend(join(t.dataDir, ASSISTANT_DIR, ASSISTANT_CONVERSATIONS_DIR, `${id}.jsonl`));
  try {
    expect(await t.call(createDeckFromConversationOp, { source: { id }, deck: deckForm })).toMatchObject({
      status: 500,
      body: { error: { code: ErrorCode.AssistantSourceWriteFailed } },
    });
  } finally {
    await restore();
  }
  expect(await usage()).toEqual({ inUse: 1, queued: 0, limit: 1 });
  expect(countWork()).toEqual(before);
  await t.call(stopKnowledgeOp, { id: first.body.id });
  expect(await usage()).toEqual({ inUse: 0, queued: 0, limit: 1 });
  expect(t.fake.prompts).toHaveLength(2);
});

async function restart() {
  const { dataDir } = t;
  await t.close();
  t = await createTestApp({ dataDir });
}

async function openLegacyData() {
  await seedMessage();
  t.fake.enqueue(script().hang());
  const healthy = (await t.call(askKnowledgeOp, { projectId, question: '正常问答' })).body;
  await t.call(stopKnowledgeOp, { id: healthy.id });
  const { dataDir } = t;
  await t.close();
  const db = new DatabaseSync(join(dataDir, 'app.db'));
  try {
    // 模拟旧版本已提交对象和来源、尚未写入执行的持久状态，保留同一页的一条正常问答。
    db.exec(`insert into knowledge_conversations (id,project_id,title,sources,permission_mode,created_at,updated_at)
      select 'old-question',project_id,'保留的问答标题',sources,permission_mode,created_at-1,updated_at-1
      from knowledge_conversations;
      insert into decks (id,title,title_edited,brief,theme,created_at,updated_at)
      values ('old-deck','保留的文稿',0,'给客户的说明','claude_code',1,1);
      insert into deck_materials (id,deck_id,seq,kind,title,content)
      values ('old-material','old-deck',1,'text','材料','已保存的材料快照');`);
    const associate = db.prepare(
      'insert into assistant_collaboration_sources(kind,id,conversation_id,seq) values(?,?,?,1)',
    );
    associate.run(EntityKind.KnowledgeConversation, 'old-question', id);
    associate.run(EntityKind.Deck, 'old-deck', id);
  } finally {
    db.close();
  }
  t = await createTestApp({ dataDir });
  return healthy.id;
}

it('旧问答与文稿保留原位置、资料和来源，重新启动服务不会补造首轮', async () => {
  const healthy = await openLegacyData();
  const check = async () => {
    const old = {
      id: 'old-question',
      title: '保留的问答标题',
      turnCount: 0,
      latest: {
        model: null,
        status: KnowledgeTurnStatus.Failed,
        answerExcerpt: null,
        citationCount: 0,
        error: { code: ErrorCode.KnowledgeNotStarted },
      },
    };
    expect(await t.call(listKnowledgeOp, {})).toMatchObject({
      status: 200,
      body: { items: [{ id: healthy, turnCount: 1, latest: { status: KnowledgeTurnStatus.Stopped } }, old] },
    });
    const { nextCursor } = (await t.call(listKnowledgeOp, { limit: 1 })).body;
    if (!nextCursor) throw new Error('No next page');
    expect((await t.call(listKnowledgeOp, { limit: 1, cursor: nextCursor })).body).toMatchObject({
      items: [old],
      nextCursor: null,
    });
    expect(await t.call(getKnowledgeOp, { id: healthy })).toMatchObject({
      status: 200,
      body: { turns: [{ seq: 1, question: '正常问答' }] },
    });
    expect(await t.call(getKnowledgeOp, { id: old.id })).toMatchObject({
      status: 200,
      body: { title: old.title, turns: [] },
    });
    expect(await t.call(stopKnowledgeOp, { id: old.id })).toMatchObject({
      status: 409,
      body: { error: { code: ErrorCode.KnowledgeNotStarted } },
    });
    expect(await t.call(listDecksOp, {})).toMatchObject({
      status: 200,
      body: { items: [{ id: 'old-deck', status: DeckStatus.Failed }] },
    });
    expect(await t.call(getDeckOp, { id: 'old-deck' })).toMatchObject({
      status: 200,
      body: {
        brief: '给客户的说明',
        runs: [],
        materials: [{ id: 'old-material' }],
        status: DeckStatus.Failed,
      },
    });
    expect(await t.call(stopDeckOp, { id: 'old-deck' })).toMatchObject({
      status: 409,
      body: { error: { code: ErrorCode.DeckNotStarted } },
    });
    const items = await list();
    expect(items).toHaveLength(2);
    expect(items.find((i) => i.id === old.id)).toMatchObject({
      seq: 1,
      attemptId: null,
      problem: ErrorCode.KnowledgeNotStarted,
    });
    expect(items.find((i) => i.id === 'old-deck')).toMatchObject({
      seq: 1,
      attemptId: null,
      problem: ErrorCode.DeckNotStarted,
    });
    expect(t.fake.sessions).toHaveLength(0);
    expect(t.fake.prompts).toHaveLength(0);
  };
  await check();
  await restart();
  await check();
});

it('在旧记录主动提问或重试大纲，复用原对象和材料且只生成一次', async () => {
  await openLegacyData();
  t.fake.enqueue(script().hang());
  const question = { id: 'old-question', question: '重新输入的完整问题' };
  expect(await t.call(followUpKnowledgeOp, question)).toMatchObject({
    status: 200,
    body: {
      id: question.id,
      turns: [{ seq: 1, question: question.question }],
    },
  });
  expect(t.fake.prompts.at(-1)?.text).toContain(question.question);
  expect((await t.call(followUpKnowledgeOp, question)).status).toBe(409);
  await t.call(stopKnowledgeOp, { id: question.id });
  t.fake.enqueue(script().hang());
  const deck = { id: 'old-deck' };
  expect(await t.call(reviseOutlineOp, deck)).toMatchObject({
    status: 200,
    body: {
      id: deck.id,
      runs: [{ attempt: { id: expect.any(String) } }],
      materials: [{ id: 'old-material' }],
    },
  });
  expect(t.fake.prompts.at(-1)?.text).toContain('已保存的材料快照');
  expect((await t.call(reviseOutlineOp, deck)).status).toBe(409);
  await t.call(stopDeckOp, deck);
  expect(t.fake.prompts).toHaveLength(2);
  const counts = countWork();
  expect(counts).toEqual({ knowledge: 2, turns: 2, decks: 1, runs: 1, materials: 1, sources: 2, attempts: 3 });
  await restart();
  expect(t.fake.prompts).toHaveLength(0);
  expect(countWork()).toEqual(counts);
  expect(await list()).toMatchObject([{ attemptId: expect.any(String) }, { attemptId: expect.any(String) }]);
});

async function failCommit(kind: typeof EntityKind.Deck | typeof EntityKind.KnowledgeConversation) {
  const file = join(t.dataDir, ASSISTANT_DIR, ASSISTANT_CONVERSATIONS_DIR, `${id}.jsonl`);
  const original = await readFile(file);
  const prompts = t.fake.prompts.length;
  const before = countWork();
  const events: ServerEventType[] = [];
  const unsubscribe = t.app.events.subscribe((e) => events.push(e.type));
  const db = new DatabaseSync(join(t.dataDir, 'app.db'));
  try {
    // 外键在 COMMIT 才检查。业务写入和 JSONL 追加都能先完成。
    db.exec(`
      CREATE TABLE repro_parent (x INTEGER PRIMARY KEY);
      CREATE TABLE repro_child (f INTEGER REFERENCES repro_parent(x) DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER repro_commit AFTER INSERT ON assistant_collaboration_sources
      BEGIN INSERT INTO repro_child VALUES (1); END;
    `);
    const result = await createWork(kind);
    expect(result).toMatchObject({ status: 500, body: { error: { code: ErrorCode.InternalError } } });
    expect(t.logs.some((e) => e.err?.message.includes('FOREIGN KEY constraint failed'))).toBe(true);
    expect(countWork()).toEqual(before);
    db.exec('DROP TRIGGER repro_commit; DROP TABLE repro_child; DROP TABLE repro_parent;');
  } finally {
    unsubscribe();
    db.close();
  }
  expect(events).not.toContain(ServerEventType.AssistantTranscript);
  expect(events).not.toContain(ServerEventType.AttemptUpdated);
  expect(events).not.toContain(ServerEventType.KnowledgeUpdated);
  expect(events).not.toContain(ServerEventType.DeckUpdated);
  expect(t.fake.prompts).toHaveLength(prompts);
  expect(await readFile(file)).toEqual(original);
  expect(await list()).toEqual([]);
}

it('来源已追加但数据库提交失败，重启后历史保留原始消息且无虚假文稿', async () => {
  await seedMessage();
  const original = t.app.services.assistant.history(id).entries;
  await failCommit(EntityKind.Deck);
  await restart();
  expect(await list()).toEqual([]);
  const entries = t.app.services.assistant.history(id).entries;
  expect(entries.filter((e) => e.kind === TranscriptEntryKind.EntityRef)).toEqual([]);
  expect(entries).toEqual(original);
  expect(t.fake.prompts).toHaveLength(0);
});

it.each([EntityKind.Deck, EntityKind.KnowledgeConversation])(
  '数据库提交失败后在原进程手动新建 %s，沿用下一序号且只生成一次',
  async (kind) => {
    await seedMessage();
    // 已经创建后由用户删除的文稿，旧卡片仍是有效历史。
    t.fake.enqueue(script().hang());
    const previous = await createWork(EntityKind.Deck);
    expect(previous.status).toBe(201);
    const deck = { id: previous.body.id };
    await t.call(stopDeckOp, deck);
    expect((await t.call(deleteDeckOp, deck)).status).toBe(204);
    const history = () => t.app.services.assistant.history(id).entries;
    const original = history();
    expect(original.at(-1)).toMatchObject({ kind: TranscriptEntryKind.EntityRef, data: deck });
    await failCommit(kind);
    expect(history()).toEqual(original);
    t.fake.enqueue(script().hang());
    const created = await createWork(kind);
    expect(created.status).toBe(201);
    expect(t.fake.prompts).toHaveLength(3);
    const seq = original.length + 1;
    const check = async () => {
      expect(history()).toMatchObject([
        ...original,
        { seq, kind: TranscriptEntryKind.EntityRef, data: { kind, id: created.body.id } },
      ]);
      expect(await list()).toMatchObject([{ seq, kind, id: created.body.id }]);
    };
    await check();
    await restart();
    await check();
    expect(t.fake.prompts).toHaveLength(0);
  },
);
