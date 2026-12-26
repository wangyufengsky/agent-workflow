import { CacheMissReason } from '@aw/shared';
import { expect, it } from 'vitest';
import { createBudgetSnapshots } from './opencode.context.ts';
import { OpencodeEventType, parseGlobalEvent } from './opencode.events.ts';

function budget(userId: string, cacheMissReason: CacheMissReason) {
  return {
    kind: 'assistant' as const,
    ownerId: 'chat',
    userId,
    cacheMissReason,
    model: 'local/one',
    receipt: { sent: [userId], folded: [], summarized: [], protected: [userId], anchor: null, summaryText: null },
    before: 100,
    after: 100,
    limit: 1000,
    systemTokens: 20,
    toolTokens: 30,
    dialogueTokens: 50,
    toolOutputTokens: 0,
    summaryTokens: 0,
    mediaTokens: 0,
    externalTokens: 0,
    outputReserve: 20,
    bytesPerToken: 4,
    calibrated: false,
    blocked: false,
    overBudgetWarning: false,
    cacheRead: null,
    cacheWrite: null,
    inputTokens: null,
    cacheHitRate: null,
  };
}

it('缓存账单按物理会话、提问与模型配对，忽略迟到、重放及摘要，零用量没有比例', () => {
  const snapshots = createBudgetSnapshots();
  const finish = (id: string, parentID: string, at: number, input: number, read: number, write: number, extra = {}) => {
    const info = {
      id,
      parentID,
      role: 'assistant',
      providerID: 'local',
      modelID: 'one',
      time: { completed: at },
      tokens: { input, output: 20, cache: { read, write } },
      ...extra,
    };
    const event = parseGlobalEvent({ payload: { type: 'message.updated', properties: { sessionID: 's', info } } });
    if (event?.type !== OpencodeEventType.Message) throw new Error('Expected a message');
    snapshots.complete(event, at);
  };
  snapshots.set('s', budget('user', CacheMissReason.FirstTurn));
  finish('old', 'other', 1, 10, 20, 30);
  finish('summary', 'user', 1, 10, 20, 30, { summary: true });
  finish('wrong', 'user', 1, 10, 20, 30, { modelID: 'two' });
  finish('error', 'user', 1, 10, 20, 30, { error: { name: 'failure' } });
  expect(snapshots.sessionCache('s', 'chat')).toBeUndefined();
  finish('a', 'user', 2, 0, 0, 0);
  expect(snapshots.get('s')).toMatchObject({ cacheRead: 0, cacheWrite: 0, inputTokens: 0, cacheHitRate: null });
  expect(snapshots.assistantCache(1, 3)).toMatchObject({
    requests: 1,
    cacheHitRate: null,
    mainReason: CacheMissReason.FirstTurn,
  });
  snapshots.set('s', budget('user', CacheMissReason.ToolsChanged));
  finish('a', 'user', 2, 0, 0, 0);
  expect(snapshots.get('s')?.cacheRead).toBeNull();
  finish('b', 'user', 3, 500, 300, 200);
  expect(snapshots.get('s')).toMatchObject({ cacheRead: 300, cacheWrite: 200, inputTokens: 500, cacheHitRate: 0.3 });
  snapshots.set('s', budget('another', CacheMissReason.Stable));
  finish('c', 'another', 4, 500, 1500, 0);
  expect(snapshots.sessionCache('s', 'chat')).toEqual({
    requests: 3,
    inputTokens: 1000,
    cacheRead: 1800,
    cacheWrite: 200,
    cacheHitRate: 0.6,
    mainReason: CacheMissReason.ToolsChanged,
  });
  expect(snapshots.sessionCache('s', 'other')).toBeUndefined();
  expect(snapshots.assistantCache(3, 4)).toMatchObject({ requests: 1, cacheHitRate: 0.3 });
  snapshots.set('s', budget('next', CacheMissReason.ModelChanged));
  finish('d', 'next', 5, 800, 200, 0);
  expect(snapshots.sessionCache('s', 'chat')?.mainReason).toBe(CacheMissReason.ModelChanged);
  snapshots.set('s', { ...budget('step', CacheMissReason.Stable), ownerId: 'task', kind: 'attempt' });
  finish('e', 'step', 6, 100, 0, 0);
  expect(snapshots.sessionCache('s', 'task')?.requests).toBe(1);
  expect(snapshots.assistantCache(5, 7)).toMatchObject({ requests: 1, cacheHitRate: 0.2 });
  snapshots.forget('s');
  expect(snapshots.assistantCache(1, 7)).toBeUndefined();
});
