import { strict as assert } from 'node:assert';
import type { DatabaseSync } from 'node:sqlite';
import {
  type AssistantConversationDTO,
  AssistantPage,
  type AssistantPageRef,
  AssistantTurnEvent,
  AssistantTurnStatus,
  confirmAssistantCallOp,
  createConversationOp,
  createProjectOp,
  listConfirmationsOp,
  listConversationsOp,
  ServerEventType,
  sendAssistantMessageOp,
  type TranscriptEntry,
  TranscriptEntryKind,
} from '@aw/shared';
import type { OpencodeEvent } from '../packages/server/src/modules/opencode/index.ts';
import type { TestApp } from '../packages/server/test/helpers/app.ts';
import { waitForEvent } from '../packages/server/test/helpers/events.ts';
import { createTestRepo } from '../packages/server/test/helpers/git.ts';
import { checkedAttempts } from './assistant-tool-evidence.ts';
import {
  identityOf,
  latestTurnId,
  nativeTurnSnapshot,
  newUserTurnId,
  scopedEntries,
  transcriptCaughtUp,
} from './assistant-turn-evidence.ts';

export const TIMEOUT = 5 * 60_000;

export async function project(t: TestApp, files: Record<string, string> = {}, name = '退款服务') {
  const repo = await createTestRepo({ files });
  const response = await t.call(createProjectOp, { name, repoPath: repo.path });
  assert.equal(response.status, 201);
  return { projectId: response.body.id, repo };
}

export async function conversation(t: TestApp, projectId?: string) {
  const response = await t.call(createConversationOp, { projectId });
  assert.equal(response.status, 201);
  return response.body.id;
}

export async function idle(t: TestApp, id: string, turns: number) {
  const ended = (c: AssistantConversationDTO) => c.id === id && !c.busy && c.usage.turns >= turns;
  const current = t.app.services.assistant.get(id);
  const state = ended(current)
    ? current
    : await waitForEvent(t.app.events, ServerEventType.AssistantUpdated, ended, TIMEOUT);
  assert.equal(state.usage.latest?.status, AssistantTurnStatus.Completed);
  return state;
}

export async function ask(
  t: TestApp,
  id: string,
  text: string,
  attachmentIds: string[] = [],
  context: AssistantPageRef = { page: AssistantPage.Home, params: {} },
) {
  const turn = t.app.services.assistant.get(id).usage.turns + 1;
  const result = await t.call(sendAssistantMessageOp, {
    id,
    text,
    attachmentIds,
    context,
  });
  assert.equal(result.status, 200);
  await idle(t, id, turn);
}

export async function confirmation(t: TestApp, id: string, operationId: string) {
  const cards = (await t.call(listConfirmationsOp, { id })).body.items;
  assert.deepEqual(
    cards.map((c) => c.operationId),
    [operationId],
  );
  const [card] = cards;
  assert.ok(card);
  return card;
}

export async function approve(t: TestApp, id: string) {
  const response = await t.call(confirmAssistantCallOp, { id });
  assert.equal(response.status, 200);
  assert.ok(response.body.result?.ok, 'confirmed action did not complete');
  return response.body.result.output;
}

export async function completed(t: TestApp, attemptId: string) {
  const get = () => t.app.services.attempts.get(attemptId);
  if (get().endedAt === null) {
    await waitForEvent(
      t.app.events,
      ServerEventType.AttemptUpdated,
      ({ attempt }) => attempt.id === attemptId && attempt.endedAt !== null,
      TIMEOUT,
    );
  }
  return get();
}

/** 只读会话可以自行查知识问答。等专员、转交结果引发的后续轮次全部完成，再核对是否重复发信。 */
export async function settled(t: TestApp, attempts: Set<string>) {
  const start = Date.now();
  while (Date.now() - start < TIMEOUT) {
    const waiting = [...attempts].find((id) => t.app.services.attempts.get(id).endedAt === null);
    if (waiting) {
      await completed(t, waiting);
      continue;
    }
    const chats = (await t.call(listConversationsOp, {})).body.items;
    const busy = chats.find((chat) => chat.busy);
    if (busy) {
      await idle(t, busy.id, busy.usage.turns);
      continue;
    }
    if ([...attempts].every((id) => t.app.services.attempts.get(id).endedAt !== null)) return;
  }
  assert.fail('pending assistant or specialist');
}

/** idle 可能早于最后一批 SSE。按本轮原生终态收齐文字、工具和步骤，避免拿上轮 ID 或半个 ID 判分。 */
export async function verifiedReply<T>(
  t: TestApp,
  db: DatabaseSync,
  id: string,
  source: 'user' | 'app',
  run: () => Promise<T>,
) {
  const before = latestTurnId(db, id);
  const entries: TranscriptEntry[] = [];
  // 同一次观察可以横跨用户轮和多次回传。记录各轮首次公布终态的位置，不让后续刷新移动边界。
  const idleAt = new Map<number, number>();
  const steps: OpencodeEvent[] = [];
  let check: (() => void) | undefined;
  const offApp = t.app.events.subscribe((event) => {
    if (event.type === ServerEventType.AssistantUpdated && event.data.id === id) {
      const turn = event.data.usage.latest;
      if (
        !event.data.busy &&
        turn &&
        turn.id > before &&
        turn.endReason === AssistantTurnEvent.Idle &&
        !idleAt.has(turn.id)
      )
        idleAt.set(turn.id, entries.length);
      return;
    }
    if (event.type !== ServerEventType.AssistantTranscript || event.data.conversationId !== id) return;
    entries.push(...event.data.entries);
    check?.();
  });
  const offNative = t.app.services.opencode.subscribe((event) => {
    if (event.type !== 'step_finished') return;
    steps.push(event);
    check?.();
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await run();
    // 回信与用户输入可能相隔很短，必须在发起用户轮前订阅。回信只认最后一个应用回合的原生消息。
    const turn = source === 'user' ? newUserTurnId(db, id, before) : latestTurnId(db, id);
    assert.ok(turn && turn > before);
    const identity = identityOf(db, id, turn);
    assert.equal(identity.source, source);
    assert.equal(identity.status, AssistantTurnStatus.Completed);
    assert.equal(identity.endReason, AssistantTurnEvent.Idle);
    const atIdle = idleAt.get(turn);
    assert.ok(atIdle !== undefined, 'Missing published idle boundary');
    const snapshot = await nativeTurnSnapshot(t, id, identity);
    assert.ok(snapshot.messages.length && snapshot.messages.every((m) => m.info.role !== 'assistant' || !m.info.error));
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Incomplete assistant transcript')), TIMEOUT);
      check = () => {
        if (transcriptCaughtUp(snapshot, entries, steps)) resolve();
      };
      check();
    });
    assert.ok(!entries.some((entry) => entry.kind === TranscriptEntryKind.Error));
    const current = scopedEntries(snapshot, entries);
    const initial = scopedEntries(snapshot, entries.slice(0, atIdle));
    checkedAttempts(snapshot.tools, current);
    return {
      result,
      entries: current,
      lateEntries: current.length - initial.length,
      atIdle: initial,
      nativeText: snapshot.texts
        .filter((p) => p.kind === 'text')
        .map((p) => p.text)
        .join(''),
    };
  } finally {
    offApp();
    offNative();
    clearTimeout(timer);
  }
}
