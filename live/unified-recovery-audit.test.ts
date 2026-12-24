// 无需模型或提供方账号。node --test live/unified-recovery-audit.test.ts
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  deleteConversationOp,
  ErrorCode,
  GitFindingStatus,
  getGitReviewOp,
  TranscriptEntryKind as Kind,
  MCP_ASSISTANT_TOOL_PREFIX as prefix,
  type TranscriptEntry,
  updateGitFindingStatusOp,
} from '@aw/shared';
import { script } from '../packages/server/test/fakes/fake-opencode.ts';
import { createTestApp } from '../packages/server/test/helpers/app.ts';
import { redirectTmpdir } from '../packages/server/test/helpers/temp.ts';
import { reconcile, workspaceCorrection } from './unified-recovery-audit.ts';
import { seedReport } from './unified-recovery-fixture.ts';
import { ask, conversation } from './unified-turn.ts';
import { transcript, unexpectedWrites } from './unified-usage.ts';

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
function pair(messageId: string, name: string, error?: string): TranscriptEntry[] {
  const identity = { tool: prefix + name, callId: 'reused' };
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

test('校验错误必须指明旧键和对应目标的现行参数，截断结果不能冒充完整定义', () => {
  assert.equal(workspaceCorrection(`Error: ${invalid}`), true);
  assert.equal(workspaceCorrection(invalid.replace('workspaceId', 'workspaceID')), false);
  assert.equal(workspaceCorrection(invalid.replace('workspaceID', 'oldName')), false);
  assert.equal(workspaceCorrection(invalid.replace('properties', 'description')), false);
  assert.equal(workspaceCorrection(invalid.slice(0, -3)), false);
  assert.equal(workspaceCorrection(undefined), false);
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
      const failed: Parameters<typeof reconcile>[0] = [];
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

test('合成报告经真实 Git、MCP 和 SQLite 保存，重启后旧号确实不存在，处理状态只能改变阻塞项', async () => {
  const temp = redirectTmpdir('aw-recovery-check-');
  try {
    let t = await createTestApp();
    try {
      const report = await seedReport(t);
      const { dataDir } = t;
      await t.close();
      t = await createTestApp({ dataDir });
      await report.unchanged(t);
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
    } finally {
      await t.close();
    }
  } finally {
    temp.cleanup();
  }
});
