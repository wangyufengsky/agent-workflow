// 无需真实模型。node --test --test-concurrency=1 live/unified-usage.test.ts
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  AttemptKind,
  AttemptStatus,
  askKnowledgeOp,
  followUpKnowledgeOp,
  getKnowledgeOp,
  McpToolName,
  OPENCODE_AGENT_NAME,
} from '@aw/shared';
import { script } from '../packages/server/test/fakes/fake-opencode.ts';
import { createTestApp } from '../packages/server/test/helpers/app.ts';
import { redirectTmpdir } from '../packages/server/test/helpers/temp.ts';
import { completed, project } from './unified-turn.ts';
import { specialistUsage, totals } from './unified-usage.ts';

test('同一知识线程的首问和追问保留各自结果，物理会话的用量和工具只算一次', async () => {
  const temp = redirectTmpdir('aw-usage-');
  try {
    const t = await createTestApp();
    try {
      const { projectId } = await project(t, { 'src/refund.ts': 'export const refund = 1;\n' });
      for (const answer of ['退款入口', '核对完毕']) {
        t.fake.enqueue(script().callTool(McpToolName.SubmitAnswer, { answer, citations: [] }), {
          agent: OPENCODE_AGENT_NAME.researcher,
        });
      }
      const first = await t.call(askKnowledgeOp, {
        projectId,
        question: '入口在哪？',
        sources: { code: true, docs: false, database: false, web: false },
      });
      assert.equal(first.status, 201);
      const { id } = first.body;
      const firstTurn = first.body.turns[0];
      assert.ok(firstTurn);
      await completed(t, firstTurn.attempt.id);
      await t.fake.settled();
      const second = await t.call(followUpKnowledgeOp, { id, question: '再核对一次' });
      assert.equal(second.status, 200);
      const followUp = second.body.turns[1];
      assert.ok(followUp);
      await completed(t, followUp.attempt.id);
      await t.fake.settled();
      const { turns } = (await t.call(getKnowledgeOp, { id })).body;
      const attempts = turns.map(({ attempt }) => t.app.services.attempts.get(attempt.id));
      assert.equal(attempts.length, 2);
      assert.notEqual(attempts[0]?.id, attempts[1]?.id);
      assert.ok(attempts[0]?.opencodeSessionId);
      assert.equal(attempts[0].opencodeSessionId, attempts[1]?.opencodeSessionId);
      const records = await specialistUsage(attempts, async (sessionId, directory) => {
        const messages = await t.app.services.opencode.sessionMessages({ sessionId, directory });
        const calls = messages.flatMap((m) =>
          m.parts.flatMap((p) => (p.type === 'tool' ? [{ tool: p.tool, status: p.state.status }] : [])),
        );
        // FakeOpencode 不持久化 step-finish，这里只替代原生计量值。
        return {
          steps: [
            { model: 'fixture', input: 10, output: 2, read: 0, write: 1, reasoning: 1 },
            { model: 'fixture', input: 14, output: 3, read: 6, write: 0, reasoning: 2 },
          ],
          calls,
        };
      });
      assert.deepEqual(
        records.map((r) => r.status),
        [AttemptStatus.Succeeded, AttemptStatus.Succeeded],
      );
      assert.equal(records[1]?.sharedUsageWith, 1);
      assert.deepEqual(totals(records.flatMap((r) => r.steps)), {
        firstInput: 10,
        steps: 2,
        input: 24,
        output: 5,
        reasoning: 3,
        cacheRead: 6,
        cacheWrite: 1,
      });
      assert.equal(records.flatMap((r) => r.calls).length, 2);
    } finally {
      await t.close();
    }
  } finally {
    temp.cleanup();
  }
});

test('不同物理会话分开计量，复用后的失败以及未获会话的尝试都保留', async () => {
  const first = {
    kind: AttemptKind.Research,
    status: AttemptStatus.Succeeded,
    directory: 'a',
    opencodeSessionId: 'one',
  };
  const attempts = [
    first,
    { ...first, directory: 'b' },
    { ...first, opencodeSessionId: 'two' },
    { ...first, status: AttemptStatus.Failed },
    { ...first, opencodeSessionId: null, status: AttemptStatus.Failed },
  ];
  const records = await specialistUsage(attempts, async (sessionId, directory) => ({
    steps: [],
    calls: [{ tool: `${directory}/${sessionId}`, status: 'completed' }],
  }));
  assert.deepEqual(
    records.map((r) => r.status),
    attempts.map((item) => item.status),
  );
  assert.deepEqual(
    records.map((r) => r.sharedUsageWith),
    [undefined, undefined, undefined, 1, undefined],
  );
  assert.deepEqual(
    records.flatMap((r) => r.calls.map((c) => c.tool)),
    ['a/one', 'b/one', 'a/two'],
  );
});
