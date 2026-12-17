import { randomUUID } from 'node:crypto';
import { type Messages, prefixDigest } from '@aw/shared/context';
import { expect, vi } from 'vitest';
import { digest } from '../../src/modules/opencode/opencode.window-store.ts';
import type { TestApp } from './app.ts';
import { handoffReply } from './continuity-model.ts';

// 默认替身没有会话内容。恢复测试需要真实的闭合步骤，才能区分模型交接与仅缩小工具目录。
export function closedStep(t: TestApp, sessionID: string) {
  const history = [
    {
      info: { id: 'checked', sessionID, role: 'assistant', time: { completed: 10 } },
      parts: [{ id: 'p1', messageID: 'checked', sessionID, type: 'text', text: '已核对第一份资料，仍需核对第二份。' }],
    },
  ] as unknown as Messages;
  return {
    reads: vi.spyOn(t.fake, 'sessionMessages').mockResolvedValue(history),
    manager: vi
      .spyOn(t.fake, 'promptDocument')
      .mockResolvedValue(handoffReply('继续核对第二份资料，然后汇报两份结果。')),
  };
}

export function windowScope(t: TestApp, directory: string, sessionId: string, userId = 'latest') {
  return t.app.server.inject({
    method: 'GET',
    url: '/internal/context/window',
    query: { sessionId, directory, userId },
    headers: { authorization: 'Bearer ' + t.app.mcpToken },
  });
}
export async function handoffWindow(
  t: TestApp,
  directory: string,
  sessionId: string,
  history: Messages,
  through: number,
) {
  const { epoch, generation } = (await windowScope(t, directory, sessionId)).json();
  return t.app.server.inject({
    method: 'POST',
    url: '/internal/context/handoff',
    headers: { authorization: 'Bearer ' + t.app.mcpToken },
    payload: {
      sessionId,
      directory,
      epoch,
      parent: generation,
      through,
      digest: prefixDigest(history, through, digest),
      primary: 'opencode/fake-model',
    },
  });
}
/** 仅在收到提供方错误后，才允许状态机对原尝试执行一次更小的恢复请求。 */
export async function recordWindow(
  t: TestApp,
  at: { directory: string; sessionId: string; messageId?: string | undefined },
  status: number | null = 400,
  prepareOnly = false,
  warm = false,
) {
  const userId = at.messageId ?? randomUUID();
  const requestId = randomUUID();
  const location = { directory: at.directory, sessionId: at.sessionId };
  const headers = { authorization: 'Bearer ' + t.app.mcpToken };
  const scope = await windowScope(t, at.directory, at.sessionId, userId);
  expect(scope.statusCode).toBe(200);
  const { ownerId, epoch, generation, recallTool, intent, reason, smallerThan, checkpoint, summary, reset } =
    scope.json();
  expect(ownerId).toBeTruthy();
  const after = smallerThan ? smallerThan - 1000 : warm ? 12000 : 8000;
  const data = {
    ...location,
    userId,
    parent: generation,
    epoch,
    reset: !!reset,
    tools: [],
    selected: [],
    progress: { intent, step: '', count: 0, recovered: false, last: '', writes: 0, seen: [] },
    snapshot: {
      ownerId,
      model: 'opencode/fake-model',
      before: after + 1100,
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
      receipt: {
        sent: [userId],
        protected: [userId],
        summarized: [],
        folded: [],
        anchor: checkpoint?.last ?? null,
        summaryText: null,
        ...(summary && { appliedDigest: digest([summary.uptoMessageId, summary.summaryText]) }),
      },
      window: {
        requestId,
        intent,
        userId,
        step: userId,
        generation,
        first: checkpoint?.first ?? null,
        last: checkpoint?.last ?? null,
        tail: userId,
        covered: checkpoint?.through ?? 0,
        eligible: checkpoint?.through ?? 0,
        scanned: 0,
        parts: checkpoint?.parts ?? 0,
        margin: 1000,
        beforeMargin: 1200,
        target: 10800,
        band: reason ?? (warm ? 'warm' : 'normal'),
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
