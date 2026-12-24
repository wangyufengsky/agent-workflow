import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  AssistantConfirmationStatus,
  AssistantPage,
  confirmAssistantCallOp,
  createConversationOp,
  getDeckOp,
  listCollaborationsOp,
  listConfirmationsOp,
  ServerEventType,
  sendAssistantMessageOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { DATABASE_FILE, openDatabase } from '../../core/db/database.ts';

let app: TestApp;
let id: string;
beforeEach(async () => {
  app = await createTestApp();
  id = (await app.call(createConversationOp, {})).body.id;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
});
const cards = async () => (await app.call(listConfirmationsOp, { id })).body.items;
async function requestDeck() {
  const form = { brief: '退款说明', materials: [{ kind: 'text', content: '按原路退回' }] };
  app.fake.enqueue(script().callDeferredTool('decks_create', form).text('请确认'));
  const idle = waitForEvent(app.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
  await app.call(sendAssistantMessageOp, {
    id,
    text: '制作退款说明',
    context: { page: AssistantPage.Home, params: {} },
  });
  await idle;
  const [card] = await cards();
  if (!card) throw new Error('Missing confirmation');
  return card.id;
}

it('确认后会话空闲时，只有仍在执行的调用显示进度，返回后显示实际结果', async () => {
  const confirmationId = await requestDeck();
  const release = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const start = app.fake.createSession.bind(app.fake);
  vi.spyOn(app.fake, 'createSession').mockImplementationOnce(async (input) => {
    entered.resolve();
    await release.promise;
    return start(input);
  });
  app.fake.enqueue(script().hang(), { agent: 'aw-slides' });
  const confirming = app.call(confirmAssistantCallOp, { id: confirmationId });
  await entered.promise;
  const running = await cards();
  const busy = app.app.services.assistant.get(id).busy;
  release.resolve();
  const response = await confirming;
  expect(busy).toBe(false);
  expect(running).toMatchObject([
    { id: confirmationId, status: AssistantConfirmationStatus.Confirmed, result: null, executing: true },
  ]);
  expect(response).toMatchObject({ status: 200, body: { result: { ok: true } } });
  expect(response.body).not.toHaveProperty('executing');
});

it('确认回执写入失败后可找到已提交的文稿，重启不再执行或重复回传', async () => {
  const confirmationId = await requestDeck();
  const { dataDir } = app;
  const raw = new DatabaseSync(join(dataDir, DATABASE_FILE));
  try {
    raw.exec(`CREATE TRIGGER stop_result BEFORE UPDATE OF result ON assistant_confirmations
      WHEN NEW.result IS NOT NULL BEGIN SELECT RAISE(ABORT, 'result write blocked'); END`);
  } finally {
    raw.close();
  }
  app.fake.enqueue(script().hang(), { agent: 'aw-slides' });
  const confirming = await app.call(confirmAssistantCallOp, { id: confirmationId });
  expect(confirming.status).toBe(500);
  const [deck] = (await app.call(listCollaborationsOp, { id })).body.items;
  if (!deck) throw new Error('Missing committed deck');
  const current = await cards();
  await app.close();
  app = await createTestApp({ dataDir });
  for (const records of [current, await cards()]) {
    expect(records).toMatchObject([
      { id: confirmationId, status: AssistantConfirmationStatus.Confirmed, result: null, producedId: deck.id },
    ]);
    expect(records[0]).not.toHaveProperty('executing');
  }
  expect((await app.call(getDeckOp, { id: deck.id })).status).toBe(200);
  expect((await app.call(confirmAssistantCallOp, { id: confirmationId })).status).toBe(409);
  expect((await app.call(listCollaborationsOp, { id })).body.items.map((item) => item.id)).toEqual([deck.id]);
  expect(app.fake.prompts).toEqual([]);
});

it('0074 无结果的历史确认升级后保留原参数，不猜测产物，不重做', async () => {
  const confirmationId = await requestDeck();
  const [pending] = await cards();
  if (!pending) throw new Error('Missing approval');
  await app.close();
  const root = await mkdtemp(join(tmpdir(), 'aw-approval-upgrade-'));
  const migrations = join(root, 'migrations');
  await cp(fileURLToPath(new URL('../../../migrations/', import.meta.url)), migrations, { recursive: true });
  const journal = join(migrations, 'meta', '_journal.json');
  const previous: { entries: { idx: number }[] } = JSON.parse(await readFile(journal, 'utf8'));
  previous.entries = previous.entries.filter(({ idx }) => idx <= 74);
  await writeFile(journal, JSON.stringify(previous));
  const backup = join(root, 'backup');
  await mkdir(backup);
  const file = join(backup, DATABASE_FILE);
  openDatabase(file, migrations).close();
  const raw = new DatabaseSync(file);
  try {
    raw
      .prepare('INSERT INTO assistant_conversations(id,title,created_at,updated_at) VALUES (?,?,1,2)')
      .run(id, '历史讨论');
    raw
      .prepare(`INSERT INTO assistant_confirmations(id,conversation_id,operation_id,input,status,result,created_at)
        VALUES (?,?,?,?,'confirmed',NULL,1)`)
      .run(confirmationId, id, pending.operationId, JSON.stringify(pending.input));
  } finally {
    raw.close();
  }
  const upgraded = join(root, 'upgraded');
  await cp(backup, upgraded, { recursive: true });
  app = await createTestApp({ dataDir: upgraded });
  const [restored] = await cards();
  expect(restored).toMatchObject({
    id: confirmationId,
    status: AssistantConfirmationStatus.Confirmed,
    input: pending.input,
    result: null,
  });
  expect(restored).not.toHaveProperty('executing');
  expect(restored).not.toHaveProperty('producedId');
  expect(app.app.services.assistant.get(id).busy).toBe(false);
  expect((await app.call(confirmAssistantCallOp, { id: confirmationId })).status).toBe(409);
  expect((await app.call(listCollaborationsOp, { id })).body.items).toEqual([]);
  expect(app.fake.prompts).toEqual([]);
});
