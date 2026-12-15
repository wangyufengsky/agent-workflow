import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import type { TestApp } from './app.ts';

/** 仅在收到提供方错误后，才允许状态机对原尝试执行一次更小的恢复请求。 */
export async function recordWindow(
  t: TestApp,
  at: { directory: string; sessionId: string; messageId?: string | undefined },
  status: number | null = 400,
  prepareOnly = false,
) {
  const userId = at.messageId ?? randomUUID();
  const requestId = randomUUID();
  const location = { directory: at.directory, sessionId: at.sessionId };
  const headers = { authorization: 'Bearer ' + t.app.mcpToken };
  const scope = await t.app.server.inject({
    method: 'GET',
    url: '/internal/context/window',
    headers,
    query: { ...location, userId },
  });
  expect(scope.statusCode).toBe(200);
  const { ownerId, epoch, generation, recallTool, intent, reason, smallerThan } = scope.json();
  expect(ownerId).toBeTruthy();
  const after = smallerThan ? smallerThan - 1000 : 8000;
  const data = {
    ...location,
    userId,
    parent: generation,
    epoch,
    reset: false,
    tools: [],
    selected: [],
    index: [],
    progress: { intent, step: '', count: 0, recovered: false, last: '', writes: 0, seen: [] },
    snapshot: {
      ownerId,
      model: 'opencode/fake-model',
      before: 9100,
      after,
      limit: 24000,
      systemTokens: 100,
      toolTokens: 0,
      dialogueTokens: after - 100,
      toolOutputTokens: 0,
      summaryTokens: 0,
      mediaTokens: 0,
      externalTokens: 0,
      outputReserve: 4000,
      bytesPerToken: 3,
      calibrated: false,
      cacheRead: 0,
      overBudgetWarning: false,
      blocked: false,
      receipt: { sent: [userId], protected: [userId], summarized: [], folded: [], anchor: null, summaryText: null },
      window: {
        requestId,
        intent,
        userId,
        step: userId,
        generation,
        first: null,
        last: null,
        tail: userId,
        covered: 0,
        eligible: 0,
        scanned: 0,
        parts: 0,
        margin: 1000,
        beforeMargin: 1200,
        target: 10800,
        band: reason ?? 'normal',
        bytes: after * 3,
        toolDigest: '0'.repeat(64),
        toolCount: 0,
        toolCountBefore: 0,
        toolTokensBefore: 0,
        mode: 'normal',
        reason: null,
        recall: !!recallTool,
        attempts: 0,
        noProgress: 0,
        recovered: false,
        writes: 0,
      },
    },
  };
  if (prepareOnly) return data;
  const reserve = await t.app.server.inject({
    method: 'POST',
    url: '/internal/context/reserve',
    headers,
    payload: data,
  });
  expect(reserve.json()).toEqual({ blocked: false });
  if (status === null) return data;
  const ack = await t.app.server.inject({
    method: 'POST',
    url: '/internal/context/received',
    headers,
    payload: { ...location, requestId, status },
  });
  expect(ack.json()).toEqual({ accepted: true });
  return data;
}
