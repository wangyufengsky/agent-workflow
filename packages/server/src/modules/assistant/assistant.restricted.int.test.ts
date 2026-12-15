import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  AutomationAction as Action,
  ASSISTANT_DIR,
  assistantAutomationOp,
  changeAssistantAutomationOp,
  createConversationOp,
  deleteConversationOp,
  DispatchStatus as S,
} from '@aw/shared';
import type { Messages } from '@aw/shared/context';
import { afterEach, expect, it, vi } from 'vitest';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';

let t: TestApp;
afterEach(async () => {
  vi.restoreAllMocks();
  await t.close();
});
const sessionId = 'ses_controlled';
const messageId = 'msg_controlled';

async function interrupted(two = false) {
  t = await createTestApp();
  const { fake, dataDir } = t;
  const id = (await t.call(createConversationOp, {})).body.id;
  await t.close();
  const dir = join(dataDir, ASSISTANT_DIR, 'automatic', messageId);
  const config = join(dir, 'opencode.json');
  mkdirSync(dir, { recursive: true });
  writeFileSync(config, JSON.stringify({ provider: { test: {} } }));
  const db = new DatabaseSync(join(dataDir, 'app.db'));
  const insert = db.prepare(
    "insert into assistant_dispatches (conversation_id,event_key,kind,subject_id,generation,status,message_id,session_id,turn_id,created_at,updated_at) values (?,?,?, ?,0,'sending',?,?,7,1,1)",
  );
  for (const key of two ? ['a', 'b'] : ['a'])
    insert.run(id, key, two ? 'delegation' : 'result', key, messageId, sessionId);
  db.prepare('insert into assistant_restricted_sessions (message_id,owner_id,turn_id,session_id) values (?,?,7,?)').run(
    messageId,
    id,
    sessionId,
  );
  db.close();
  const remove = vi.spyOn(fake, 'deleteSession');
  t = await createTestApp({ dataDir, fake });
  const pending = (await t.call(assistantAutomationOp, { id })).body;
  expect(pending.uncertain).toBe(true);
  expect(remove).not.toHaveBeenCalled();
  const resolve = (action: Action, n = 0) =>
    t.call(changeAssistantAutomationOp, {
      id,
      action,
      generation: pending.generation,
      deliveryId: pending.deliveries[n]?.id,
    });
  return { id, dir, config, remove, resolve, dataDir, fake };
}

it('待核实只保留物理回执，最后一项确认后清理，共用物理会话只删除一次', async () => {
  const { resolve, config, remove, dir, fake } = await interrupted(true);
  expect(existsSync(config)).toBe(false);
  expect((await resolve(Action.Acknowledge)).body.uncertain).toBe(true);
  expect(remove).not.toHaveBeenCalled();
  expect((await resolve(Action.Acknowledge, 1)).body.uncertain).toBe(false);
  await t.close();
  expect(remove.mock.calls.map(([r]) => r.sessionId)).toEqual([sessionId]);
  expect(existsSync(dir)).toBe(false);
  expect(fake.prompts).toHaveLength(0);
});

it('核实仅回写同一物理回复的可见文本，重启不重复写入和删除', async () => {
  const { id, resolve, remove, dir, dataDir, fake } = await interrupted();
  const part = { id: 'prt_1', type: 'text', messageID: 'reply', sessionID: sessionId, text: '已核对' } as const;
  const history: Messages = [
    {
      info: {
        id: messageId,
        role: 'user',
        sessionID: sessionId,
        time: { created: 1 },
        agent: 'probe',
        model: { providerID: 'p', modelID: 'm' },
      },
      parts: [],
    },
    {
      info: {
        id: 'reply',
        role: 'assistant',
        sessionID: sessionId,
        parentID: messageId,
        time: { created: 2, completed: 3 },
        mode: 'agent',
        modelID: 'm',
        providerID: 'p',
        agent: 'probe',
        path: { root: '/', cwd: '/' },
        cost: 0,
        tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
        finish: 'stop',
      },
      parts: [
        part,
        { ...part, id: 'prt_2', sessionID: 'ses_other', text: 'cross-session' },
        { ...part, id: 'prt_3', messageID: 'unrelated', text: 'cross-message' },
        { ...part, id: 'prt_4', ignored: true, text: 'dropped' },
        { ...part, id: 'prt_5', synthetic: true, text: 'synthetic' },
      ],
    },
  ];
  vi.spyOn(fake, 'sessionMessages').mockResolvedValue(history);
  expect((await resolve(Action.Verify)).body.deliveries[0]?.status).toBe(S.Completed);
  await t.close();
  t = await createTestApp({ dataDir, fake });
  expect(t.app.services.assistant.history(id).entries.map((e) => e.data)).toEqual([{ text: '已核对', offset: 0 }]);
  expect(remove.mock.calls.map(([r]) => r.sessionId)).toEqual([sessionId]);
  expect(existsSync(dir)).toBe(false);
  expect(fake.prompts).toHaveLength(0);
});

it('删除对话后仍能在下次启动回收清理失败的临时会话', async () => {
  const { id, remove, dataDir, fake, dir } = await interrupted();
  remove.mockRejectedValueOnce(new Error('offline'));
  expect((await t.call(deleteConversationOp, { id })).status).toBe(204);
  await t.close();
  expect(remove).toHaveBeenCalledTimes(1);
  t = await createTestApp({ dataDir, fake });
  await t.close();
  expect(remove.mock.calls.map(([r]) => r.sessionId)).toEqual([sessionId, sessionId]);
  expect(existsSync(dir)).toBe(false);
});
