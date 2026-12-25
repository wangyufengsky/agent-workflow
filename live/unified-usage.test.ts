// 无需真实模型。node --test --test-concurrency=1 live/unified-usage.test.ts
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  AssistantToolName,
  AttemptKind,
  AttemptStatus,
  askKnowledgeOp,
  ErrorCode,
  followUpKnowledgeOp,
  getKnowledgeOp,
  MCP_TOOL_PREFIX,
  McpToolName,
  OPENCODE_AGENT_NAME,
} from '@aw/shared';
import { script } from '../packages/server/test/fakes/fake-opencode.ts';
import { createTestApp } from '../packages/server/test/helpers/app.ts';
import { runAssistantTurn, runDeferredTool } from '../packages/server/test/helpers/assistant-tools.ts';
import { redirectTmpdir } from '../packages/server/test/helpers/temp.ts';
import { reconcile } from './assistant-tool-evidence.ts';
import { caseEffects, runMeasured, specialistCall } from './unified-observation.ts';
import { audit } from './unified-recovery-audit.ts';
import { completed, conversation, project } from './unified-turn.ts';
import {
  calls,
  observedSteps,
  scoreRequests,
  specialistUsage,
  totals,
  transcript,
  unexpectedWrites,
} from './unified-usage.ts';

test('主会话先断言失败也要等待下级完成，只结算一次并保留原错误', async () => {
  const error = new Error('unexpected recipient');
  const steps: string[] = [];
  await assert.rejects(
    runMeasured(
      () => Promise.reject(error),
      async () => {
        steps.push('peer');
      },
      async (succeeded, settled) => {
        steps.push(`report:${succeeded}:${settled}`);
      },
    ),
    (actual) => actual === error,
  );
  assert.deepEqual(steps, ['peer', 'report:false:true']);
});

test('等待与目标同时失败也只写一次不完整报告，两个错误均可追溯', async () => {
  const errors = [new Error('wrong reply'), new Error('pending peer')];
  const reports: boolean[][] = [];
  await assert.rejects(
    runMeasured(
      () => Promise.reject(errors[0]),
      () => Promise.reject(errors[1]),
      async (succeeded, settled) => {
        reports.push([succeeded, settled]);
      },
    ),
    (actual) => {
      assert.ok(actual instanceof AggregateError);
      assert.deepEqual(actual.errors, errors);
      return true;
    },
  );
  assert.deepEqual(reports, [[false, false]]);
});

test('临时摘要只计未被原生消息覆盖的步骤，排除夹具、重放和已入账的步骤', () => {
  const evidence = observedSteps();
  const step = {
    type: 'step_finished' as const,
    sessionId: 'main',
    messageId: 'first',
    partId: 'one',
    tokens: { input: 31, output: 3 },
    cost: 0,
  };
  evidence.record(step);
  evidence.record({ ...step, sessionId: 'fixture' });
  evidence.account(step.sessionId, step.messageId, step.partId);
  const sample = { settled: true, measured: true, autoCompactions: 0, fixtures: new Set(['fixture']) };
  assert.equal(evidence.report(sample).complete, true);
  assert.equal(evidence.report({ ...sample, settled: false }).complete, false);
  assert.equal(evidence.report({ ...sample, measured: false }).complete, false);
  assert.equal(evidence.report({ ...sample, autoCompactions: 1 }).complete, false);
  const extra = {
    ...step,
    sessionId: 'short-lived',
    tokens: { ...step.tokens, reasoning: 14, cache: { read: 51, write: 9 } },
  };
  evidence.record(extra);
  assert.deepEqual(evidence.report(sample).additional, {
    steps: 1,
    inputWithoutCache: 31,
    output: 3,
    cacheRead: 51,
    cacheWrite: 9,
    reasoning: 14,
  });
  evidence.record(extra);
  evidence.record(extra);
  evidence.record({ ...extra, messageId: 'second', tokens: { input: 7, output: 2 } });
  assert.deepEqual(evidence.report({ ...sample, autoCompactions: 1 }), {
    settled: true,
    complete: false,
    autoCompactions: 1,
    additional: { steps: 2, inputWithoutCache: 38, output: 5, cacheRead: null, cacheWrite: null, reasoning: null },
  });
});

test('定时清单只读，拒绝修改仍计误写，等待仅在结束时仍未撤销才扣分', async () => {
  const temp = redirectTmpdir('aw-usage-');
  try {
    const t = await createTestApp();
    try {
      const id = await conversation(t);
      const tool = AssistantToolName.SessionScheduleManage;
      // FakeOpencode 的消息只保留成功工具。订阅原生终态以核对被拒请求。
      const parts: Parameters<typeof reconcile>[0][number][] = [];
      const stop = t.app.services.opencode.subscribe((event) => {
        if (event.type === 'tool' && (event.status === 'completed' || event.status === 'error'))
          parts.push({ tool: event.tool, messageID: event.messageId, callID: event.callId, state: event });
      });
      const writes = () => {
        const { attempts, complete } = reconcile(parts, transcript(t, id));
        const history = unexpectedWrites('tasks_create', [{ role: 'main', calls: calls(t, id) }]);
        const native = scoreRequests('draft', 'tasks_create', [{ role: 'main', attempts, projected: complete }]);
        assert.ok(native.projected);
        assert.deepEqual(native.unrelated, history);
        return history;
      };
      assert.equal((await runDeferredTool(t, id, tool, { action: 'list' })).isError, false);
      assert.equal(calls(t, id)[0]?.tool, tool);
      assert.deepEqual(writes(), []);
      const [schedule] = await audit({ t, facts: {} }, id, 'tasks_create');
      assert.equal(schedule?.name, tool);
      assert.equal((await runDeferredTool(t, id, tool, { action: 'update', scheduleId: 'missing' })).isError, true);
      stop();
      assert.deepEqual(writes(), [{ role: 'main', tool }]);

      await runAssistantTurn(
        t,
        id,
        script().callAppTool(AssistantToolName.SessionWait, { delaySeconds: 300, reason: 'test' }),
      );
      for (const name of ['spawn-recovery', 'spawn', 'send', 'lookup', 'review', 'draft', 'slide']) {
        assert.equal((await caseEffects(t, name, new Set())).checks.noPendingWaits, false);
      }
      const wait = t.app.services.assistant.timers.list().waits[0];
      assert.ok(wait);
      assert.ok(t.app.services.assistant.timers.cancel({ waitId: wait.id }));
      assert.equal((await caseEffects(t, 'draft', new Set())).checks.noPendingWaits, true);
    } finally {
      await t.close();
    }
  } finally {
    temp.cleanup();
  }
});

test('专员拒绝只保留已识别错误码，不记录原始文本或嵌套的业务错误', () => {
  const tool = McpToolName.SubmitFindings;
  const error = JSON.stringify({ code: ErrorCode.ValidationFailed, message: 'private input' });
  assert.deepEqual(specialistCall(MCP_TOOL_PREFIX + tool, { status: 'error', error: `Error: ${error}` }), {
    tool,
    status: 'error',
    code: ErrorCode.ValidationFailed,
  });
  assert.deepEqual(specialistCall(tool, { status: 'completed', output: `{"nested":${error}}` }), {
    tool,
    status: 'completed',
    code: null,
  });
});

test('审查提交单列 comparison 是否出现，保留退回状态，原始参数和其他工具不进入这个字段', () => {
  const tool = McpToolName.SubmitFindings;
  const error = JSON.stringify({ code: ErrorCode.ValidationFailed });
  const rejected = { status: 'error', error, input: { summary: 'internal', comparison: null } };
  const accepted = { status: 'completed', input: { summary: 'internal' } };
  assert.deepEqual(specialistCall(MCP_TOOL_PREFIX + tool, rejected), {
    tool,
    status: rejected.status,
    code: ErrorCode.ValidationFailed,
    hasComparison: true,
  });
  assert.deepEqual(specialistCall(tool, accepted), { tool, status: accepted.status, code: null, hasComparison: false });
  assert.deepEqual(specialistCall(McpToolName.SubmitAnswer, rejected), {
    tool: McpToolName.SubmitAnswer,
    status: rejected.status,
    code: ErrorCode.ValidationFailed,
  });
});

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
      assert.equal((await caseEffects(t, 'draft', new Set())).checks.noNewKnowledge, false);
      assert.equal((await caseEffects(t, 'draft', new Set([id]))).checks.noNewKnowledge, true);
      assert.equal((await caseEffects(t, 'lookup', new Set())).checks.noNewKnowledge, undefined);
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
