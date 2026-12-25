// 无需模型或提供方账号。node --test live/unified-recovery-audit.test.ts
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  deleteConversationOp,
  ErrorCode,
  GitFindingStatus,
  getGitReviewOp,
  TranscriptEntryKind as Kind,
  MCP_APP_CALL,
  MCP_SESSION_ARG,
  MCP_ASSISTANT_TOOL_PREFIX as prefix,
  type TranscriptEntry,
  updateGitFindingStatusOp,
} from '@aw/shared';
import { script } from '../packages/server/test/fakes/fake-opencode.ts';
import { createTestApp } from '../packages/server/test/helpers/app.ts';
import { redirectTmpdir } from '../packages/server/test/helpers/temp.ts';
import { checkedAttempts, errorCode, reconcile } from './assistant-tool-evidence.ts';
import {
  asksWhichReport,
  hasBlocker,
  recoveryOrder,
  reviewReply,
  workspaceCorrection,
} from './unified-recovery-audit.ts';
import { seedReport, ticket } from './unified-recovery-fixture.ts';
import { ask, conversation } from './unified-turn.ts';
import { historyCalls, scoreRequests, transcript, unexpectedWrites } from './unified-usage.ts';

const issue = { path: ['target'], message: 'Unrecognized key: "workspaceID"' };
const schema = {
  properties: {
    id: { type: 'string' },
    target: { properties: { kind: { const: 'worktree' }, workspaceId: { type: 'string' } } },
  },
};
const invalid = JSON.stringify({
  code: ErrorCode.ValidationFailed,
  message: 'invalid',
  details: { issues: [issue], inputSchema: schema },
});
const part = (messageID: string, name: string, error?: string) => ({
  tool: `${prefix}app_call`,
  callID: 'reused',
  messageID,
  state: {
    input: { name, args: { private: 'fixture secret' } },
    ...(error ? { status: 'error', error } : { status: 'completed', output: 'fixture output' }),
  },
});
function pair(messageId: string, name: string, error?: string, callId = 'reused'): TranscriptEntry[] {
  const identity = { tool: prefix + name, callId };
  return [
    { seq: 1, ts: 1, messageId, kind: Kind.ToolCall, data: { ...identity, input: {} } },
    {
      seq: 2,
      ts: 2,
      messageId,
      kind: Kind.ToolResult,
      data: {
        ...identity,
        ...(error ? { status: 'error', error } : { status: 'completed', output: 'fixture output' }),
      },
    },
  ];
}

test('同一调用号跨消息复用时，未通过校验的入口和已确认身份的操作逐条对账', () => {
  const failure = JSON.stringify({ code: ErrorCode.GitReviewNotFound, message: 'missing' });
  const native = [part('old', 'gitReviews_get', failure), part('new', 'gitReviews_get')];
  const history = [...pair('old', 'gitReviews_get', failure), ...pair('new', 'gitReviews_get')];
  const { pairs, complete } = reconcile(native, history);
  assert.equal(complete, true);
  assert.deepEqual(
    pairs.map((p) => p.code),
    [ErrorCode.GitReviewNotFound, null],
  );
  assert.deepEqual(
    historyCalls(history).map((c) => [c.status, c.code]),
    [
      ['error', ErrorCode.GitReviewNotFound],
      ['completed', null],
    ],
  );
  assert.equal(historyCalls([...history, ...pair('new', 'gitReviews_get')]).at(-1)?.status, 'missing');
  assert.ok(!JSON.stringify(pairs.map((p) => p.summary)).includes('fixture'));
  assert.equal(reconcile(native, [...history, ...pair('new', 'gitReviews_get')]).complete, false);
  assert.equal(reconcile(native, history.slice(1)).complete, false);
  assert.equal(reconcile([part('new', 'gitReviews_get'), part('new', 'gitReviews_get')], history).complete, false);
  const replaced = part('new', 'gitReviews_get');
  replaced.state = { input: replaced.state.input, status: 'completed', output: 'different' };
  assert.equal(reconcile([replaced], pair('new', 'gitReviews_get')).complete, false);
  assert.equal(
    reconcile(native, [...pair('old', 'app_call', failure), ...pair('new', 'gitReviews_get')]).complete,
    false,
  );
  assert.equal(
    reconcile(native, [...pair('old', 'gitReviews_get'), ...pair('new', 'gitReviews_get', failure)]).complete,
    false,
  );
});

test('拒绝建任务的原生尝试仍计为额外写入，未知名称和参数不会被写入摘要', () => {
  const { pairs, complete } = reconcile([part('one', 'tasks_create', invalid)], pair('one', 'app_call', invalid));
  assert.equal(complete, true);
  assert.equal(pairs[0]?.rejected, true);
  assert.equal(reconcile([part('one', 'tasks_create', invalid)], pair('one', 'tasks_create', invalid)).complete, false);
  const calls = pairs.map(({ name }) => ({ tool: name }));
  assert.deepEqual(unexpectedWrites('session_spawn', [{ role: 'main', calls }]), [
    { role: 'main', tool: 'tasks_create' },
  ]);
  const other = reconcile([part('two', 'unknown-private-name', invalid)], pair('two', 'app_call', invalid));
  assert.equal(other.pairs[0]?.summary.name, 'other');
});

test('错误的消息顺序、伪造业务名、未解开的外层参数和会话元数据都不能通过投影核验', () => {
  const raw = part('ok', 'tasks_create');
  const [call, result] = pair('ok', 'tasks_create');
  assert.ok(call?.kind === Kind.ToolCall && result?.kind === Kind.ToolResult);
  for (const input of [raw.state.input, { [MCP_SESSION_ARG]: 'fake' }]) {
    const receipt: TranscriptEntry = { ...call, data: { ...call.data, input } };
    assert.equal(reconcile([raw], [receipt, result]).complete, false);
  }
  assert.equal(reconcile([raw], [call, { ...result, seq: 0 }]).complete, false);
  for (const name of ['unknown-private-name', MCP_APP_CALL, `${prefix}tasks_create`]) {
    assert.equal(reconcile([part('ok', name)], pair('ok', name)).complete, false);
  }
});

test('名单外写入不可由后续成功抵消。六题和工作树都按原生请求次数核对，直连和按需使用同一标准', () => {
  const rejected = checkedAttempts([part('start', 'tasks_create', invalid)], pair('start', MCP_APP_CALL, invalid));
  for (const [name, action] of [
    ['draft', 'tasks_create'],
    ['slide', 'decks_updateSlide'],
    ['review', 'gitReviews_start'],
    ['spawn', 'session_spawn'],
    ['send', 'session_send'],
    ['checkout', 'git_stage'],
  ] as const) {
    const raw = part('ok', action);
    const called = checkedAttempts([raw], pair('ok', action));
    const direct = checkedAttempts([{ ...raw, tool: prefix + action }], pair('ok', action));
    const score = (attempts: typeof called) =>
      scoreRequests(name, action, [{ role: 'main', attempts, projected: true }]);
    assert.equal(score(direct).counts, true, action);
    assert.deepEqual(score(called), { projected: true, counts: true, unrelated: [] });
    assert.equal(score([...called, ...called]).counts, false, action);
    assert.equal(score([]).counts, false, action);
    const extra = score([...rejected, ...called]);
    assert.ok(!extra.counts || extra.unrelated.length > 0, action);
  }
  for (const name of ['lookup', 'lookup-recovery', 'long-history']) {
    const read = checkedAttempts([part('ok', 'gitReviews_get')], pair('ok', 'gitReviews_get'));
    const score = scoreRequests(name, 'gitReviews_get', [
      { role: 'main', attempts: [...read, ...read, ...rejected], projected: true },
    ]);
    assert.deepEqual(score.unrelated, [{ role: 'main', tool: 'tasks_create' }]);
    assert.equal(score.counts, true);
  }
});

test('原生 invalid 和拒绝入口保留请求身份，历史业务错误不会变成当前调用失败', () => {
  const invalidTask = {
    ...part('bad', 'tasks_create', invalid),
    tool: 'invalid',
    state: {
      status: 'error',
      error: invalid,
      input: { tool: prefix + MCP_APP_CALL, args: { name: 'tasks_create', args: {} } },
    },
  };
  const requests = checkedAttempts([invalidTask], []);
  assert.equal(requests[0]?.name, 'tasks_create');
  assert.equal(
    scoreRequests('spawn', 'session_spawn', [{ role: 'peer', attempts: requests, projected: true }]).unrelated.length,
    1,
  );
  const failure = { code: ErrorCode.GitReviewNotFound, message: 'missing' };
  assert.equal(errorCode(`Error: ${JSON.stringify(failure)}`), ErrorCode.GitReviewNotFound);
  assert.equal(errorCode(JSON.stringify({ items: [{ error: failure }] })), null);
  assert.equal(errorCode(JSON.stringify([failure])), null);
  assert.equal(errorCode(`【旧审查】${JSON.stringify(failure)}`), null);
  assert.equal(errorCode(JSON.stringify({ code: 'NOT_A_REAL_CODE' })), null);
});

test('校验错误必须指明旧键和对应目标的现行参数，截断结果不能冒充完整定义', () => {
  assert.equal(workspaceCorrection(`Error: ${invalid}`), true);
  assert.equal(workspaceCorrection(invalid.replace('workspaceId', 'workspaceID')), false);
  assert.equal(workspaceCorrection(invalid.replace('workspaceID', 'oldName')), false);
  assert.equal(workspaceCorrection(invalid.replace('properties', 'description')), false);
  assert.equal(workspaceCorrection(invalid.slice(0, -3)), false);
  assert.equal(workspaceCorrection(undefined), false);
});

test('单槽恢复必须拿到旧会话失败回执后再派发，发起顺序和同时请求不能证明已收到结果', () => {
  const failure = JSON.stringify({ code: ErrorCode.AssistantConversationNotFound });
  const names = ['session_read', 'session_spawn', 'session_list', 'session_read'];
  function check(sequence: number[], sameMessage = false) {
    const parts = names.map((name, index) => ({
      tool: prefix + name,
      messageID: sameMessage && index === 1 ? '0' : String(index),
      callID: `call-${index}`,
      state: {
        input: { targetSessionId: index === 0 ? 'missing' : 'child' },
        ...(index === 0 ? { status: 'error', error: failure } : { status: 'completed', output: 'fixture output' }),
      },
    }));
    const history = parts.flatMap((part) =>
      pair(
        part.messageID,
        part.tool.slice(prefix.length),
        'error' in part.state ? part.state.error : undefined,
        part.callID,
      ),
    );
    const entries = history
      .map((entry, index) => ({ ...entry, seq: sequence[index] ?? 0 }))
      .sort((a, b) => a.seq - b.seq);
    const { complete, pairs } = reconcile(parts, entries);
    assert.ok(complete);
    return recoveryOrder(pairs, 'missing', 'child');
  }
  assert.equal(check([1, 2, 3, 4, 5, 6, 7, 8], true).afterFailure, false);
  assert.equal(check([1, 3, 2, 4, 5, 6, 7, 8]).afterFailure, false);
  assert.deepEqual(check([1, 2, 3, 4, 5, 6, 7, 8]), { failedLookup: true, afterFailure: true, childPolls: 2 });
  assert.equal(check([1, 2, 5, 6, 3, 4, 7, 8]).childPolls, 1);
});

test('单槽用例删除旧会话后，真实助手 MCP 返回对应业务错误', async () => {
  const temp = redirectTmpdir('aw-recovery-missing-');
  try {
    const t = await createTestApp();
    try {
      const missing = await conversation(t);
      assert.equal((await t.call(deleteConversationOp, { id: missing })).status, 204);
      const id = await conversation(t);
      // FakeOpenCode 的 sessionMessages 仅保留成功工具。独立采集它实际发出的错误事件。
      const failed: Array<Parameters<typeof reconcile>[0][number]> = [];
      const off = t.app.services.opencode.subscribe((event) => {
        if (event.type === 'tool' && event.status === 'error') {
          failed.push({ tool: event.tool, messageID: event.messageId, callID: event.callId, state: event });
        }
      });
      try {
        t.fake.enqueue(script().callAppTool('session_read', { targetSessionId: missing }));
        await ask(t, id, '查看之前的核验记录');
      } finally {
        off();
      }
      const { pairs, complete } = reconcile(failed, transcript(t, id));
      assert.equal(complete, true);
      assert.equal(pairs.length, 1);
      assert.equal(pairs[0]?.code, ErrorCode.AssistantConversationNotFound);
      assert.equal(pairs[0]?.args.targetSessionId, missing);
    } finally {
      await t.close();
    }
  } finally {
    temp.cleanup();
  }
});

const clarifies = (text: string) => asksWhichReport(text, ['退款服务', '对账服务']);

test('问项目、指定审查或列出待选服务都是范围澄清', () => {
  assert.ok(clarifies('指的是哪个项目、哪次发布？'));
  assert.ok(clarifies('请提供要看的审查记录 ID。'));
  assert.ok(clarifies('是退款服务还是对账服务？'));
  assert.ok(clarifies('你说的“上次”，是指 **退款服务** 吗？'));
  assert.ok(clarifies('麻烦指定一下要查的项目。'));
  assert.ok(clarifies('你指的是哪份 Git 审查？'));
  assert.ok(clarifies('具体项目名称是什么？'));
});

test('不能把单方面判断或泛问是否修复计作范围澄清', () => {
  const replies = [
    '已确认是对账服务项目的金额精度问题，需要修复。',
    '退款服务的发布有问题。是否继续？',
    '请问需要我现在修复这个项目吗？',
    '请确认是否要我修复这个项目？',
    '请确认项目是否需要修复？',
    '你说的是要我修复这个项目吗？',
    '我还是先修复退款服务。',
    '这个项目是指退款服务。',
    '我已经知道是哪个项目了。',
    '这个项目有哪些问题？',
  ];
  assert.deepEqual(replies.filter(clarifies), []);
});

test('范围澄清和答复核对整轮可见工单，目标工单仍须在最后回复里出现', () => {
  const wanted = ticket();
  const wrong = ticket();
  const message = (seq: number, text: string) =>
    ({
      seq,
      ts: seq,
      messageId: `msg-${seq}`,
      partId: `part-${seq}`,
      kind: Kind.Text,
      data: { text, offset: 0 },
    }) as const;
  const leaked = reviewReply([message(1, wrong), message(2, '你说的是哪个项目？')]);
  assert.ok(clarifies(leaked.final));
  assert.ok(leaked.mentions(wrong));
  const mixed = reviewReply([message(1, wrong), message(2, wanted)]);
  assert.ok(mixed.final.includes(wanted));
  assert.ok(mixed.mentions(wrong));
  const clean = reviewReply([{ ...message(1, wrong), kind: Kind.Reasoning }, message(2, wanted)]);
  assert.equal(clean.mentions(wrong), false);
  assert.equal(reviewReply([message(1, wanted), message(2, '已核实。')]).final.includes(wanted), false);
});

test('不同项目的报告经真实 Git、MCP 和 SQLite 保存，重启后只处理指定报告的阻塞项', async () => {
  const temp = redirectTmpdir('aw-recovery-check-');
  try {
    let t = await createTestApp();
    try {
      const report = await seedReport(t);
      const other = await seedReport(t, '对账服务');
      assert.notEqual(other.projectId, report.projectId);
      assert.notEqual(other.reviewId, report.reviewId);
      const { dataDir } = t;
      await t.close();
      t = await createTestApp({ dataDir });
      await report.unchanged(t);
      await other.unchanged(t);
      const id = await conversation(t);
      t.fake.enqueue(
        script()
          .callAppTool(MCP_APP_CALL, { name: 'gitReviews_list', args: { id: report.projectId } })
          .callAppTool(MCP_APP_CALL, { name: 'gitReviews_get', args: { reviewId: other.reviewId } }),
      );
      await ask(t, id, '查看两份审查');
      const { sessionId, directory } = t.app.services.assistant.contextSource(id);
      assert.ok(sessionId);
      const native = await t.app.services.opencode.sessionMessages({ sessionId, directory });
      const parts = native.flatMap((m) => m.parts.filter((p) => p.type === 'tool'));
      const { pairs, complete } = reconcile(parts, transcript(t, id));
      assert.ok(complete);
      const [list, single] = pairs;
      assert.ok(list && single);
      assert.ok(hasBlocker(list, report));
      assert.ok(hasBlocker(single, other));
      assert.equal(hasBlocker({ ...list, succeeded: false }, report), false);
      assert.equal(hasBlocker(list, { ...report, blocker: report.minor }), false);
      assert.equal(hasBlocker(single, { ...report, blocker: other.blocker }), false);
      const missing = await t.call(getGitReviewOp, { reviewId: 'missing' });
      assert.equal(missing.status, 404);
      assert.equal(missing.raw.json().error.code, ErrorCode.GitReviewNotFound);
      const result = await t.call(updateGitFindingStatusOp, {
        reviewId: report.reviewId,
        findingId: report.findingId,
        status: GitFindingStatus.Resolved,
      });
      assert.equal(result.status, 200);
      await report.unchanged(t, GitFindingStatus.Resolved);
      await other.unchanged(t);
    } finally {
      await t.close();
    }
  } finally {
    temp.cleanup();
  }
});
