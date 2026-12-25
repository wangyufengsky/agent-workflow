// node --test --test-concurrency=1 live/assistant-tool-evidence.test.ts
import { strict as assert } from 'node:assert';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  cancelAssistantCallOp,
  ErrorCode,
  GitReviewTarget,
  TranscriptEntryKind as Kind,
  listConfirmationsOp,
  listGitReviewsOp,
  listTasksOp,
  MCP_APP_CALL,
  MCP_APP_TOOLS,
  MCP_ASSISTANT_TOOL_PREFIX as prefix,
  startGitReviewOp,
  type TranscriptEntry,
} from '@aw/shared';
import { SkillName } from '../packages/builtin/src/skills.ts';
import { createToolGuides } from '../packages/server/src/modules/assistant/assistant.tool-guides.ts';
import { script } from '../packages/server/test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../packages/server/test/helpers/app.ts';
import { readAssistantGuideRegistry } from '../packages/server/test/helpers/assistant-guide-registry.ts';
import { redirectTmpdir } from '../packages/server/test/helpers/temp.ts';
import {
  checkedAttempts,
  completedOperations,
  loadedSkills,
  mcpBody,
  methodIndex,
  object,
  receivedBefore,
  reconcile,
} from './assistant-tool-evidence.ts';
import { workspaceCorrection } from './unified-recovery-audit.ts';
import { ask, confirmation, conversation, project } from './unified-turn.ts';
import { attemptedWrites, historyCalls, scoreRequests, transcript } from './unified-usage.ts';

function delivery(tool: string, input: Record<string, unknown>, output: string, callId = 'method'): TranscriptEntry[] {
  const link = { tool, callId };
  return [
    { kind: Kind.ToolCall, messageId: 'a', seq: 1, ts: 1, data: { ...link, input } },
    { kind: Kind.ToolResult, messageId: 'a', seq: 2, ts: 2, data: { ...link, status: 'completed', output } },
  ];
}

test('业务产物须在来源读取成功后发起，不能借用错误、缺失或错误身份的回执', () => {
  const name = 'read_sheet';
  const input = { attachment_id: 'sales' };
  const proof = (entries: TranscriptEntry[]) => completedOperations(entries, name);
  const read = delivery(prefix + name, input, '{"sheet":"明细"}');
  assert.deepEqual(proof(read), [{ name, message: 'a', sent: 1, received: 2, input, output: { sheet: '明细' } }]);
  assert.deepEqual(proof(delivery(name, input, '{}')), []);
  assert.deepEqual(proof(delivery(prefix + name, input, JSON.stringify({ code: ErrorCode.ValidationFailed }))), []);
  assert.deepEqual(proof(read.slice(0, 1)), []);
  function ordered(messageId: string, parallel = false) {
    const create = delivery(`${prefix}create_docx`, { file: '汇总.docx' }, '{"file":"汇总.docx"}', 'write');
    const entries = [
      ...read.map((e) => (parallel && e.kind === Kind.ToolResult ? { ...e, seq: 4 } : e)),
      ...create.map((e) => ({ ...e, seq: e.seq + (parallel ? 1 : 2), messageId })),
    ].sort((a, b) => a.seq - b.seq);
    const [output] = completedOperations(entries, 'create_docx');
    assert.ok(output);
    return proof(entries).some((source) => receivedBefore(source, output));
  }
  assert.equal(ordered('b'), true);
  assert.equal(ordered('b', true), false);
  assert.equal(ordered('a'), false);
});

test('图表及文档用的原生请求摘要区分列出定时清单和尝试修改', () => {
  const name = 'session_schedule_manage';
  const changes = (args: Record<string, unknown>, output: string) => {
    const entries = delivery(prefix + name, args, output);
    const state = { status: 'completed', input: { name, args }, output };
    const attempts = checkedAttempts(
      [{ tool: prefix + MCP_APP_CALL, messageID: 'a', callID: 'method', state }],
      entries,
    );
    return attemptedWrites('create_docx', [{ role: 'main', attempts }]);
  };
  assert.deepEqual(changes({ action: 'list' }, '{"items":[]}'), []);
  assert.deepEqual(changes({ action: 'delete', scheduleId: 'fixture' }, '{"deleted":true}'), [
    { role: 'main', tool: name },
  ]);
});

test('专业节点只计算有对应成功回执的 Skill，同名工具或其他消息的回执不能替代', () => {
  const entries = delivery('skill', { name: SkillName.FrontendDevelopment }, 'loaded');
  assert.deepEqual(loadedSkills(entries), [SkillName.FrontendDevelopment]);
  assert.deepEqual(loadedSkills(entries.slice(0, 1)), []);
  assert.deepEqual(loadedSkills(entries.map((e) => (e.kind === Kind.ToolResult ? { ...e, messageId: 'b' } : e))), []);
  assert.deepEqual(
    loadedSkills(entries.map((e) => (e.kind === Kind.ToolResult ? { ...e, data: { ...e.data, status: 'error' } } : e))),
    [],
  );
});

test('核对真实注册表中的旧 Skill、分组和正文。目录搜索、单项参数和空标题均不能冒充阅读', async () => {
  const temp = redirectTmpdir('aw-live-method-');
  try {
    const { tools, skills } = await readAssistantGuideRegistry();
    const guides = createToolGuides(tools, skills);
    const scope = { visible: new Set(tools.map((t) => t.name)), direct: new Set<string>(), maxBytes: 1024 * 1024 };
    for (const [skill, group, operation] of [
      [SkillName.TaskRequirement, 'task-create', 'tasks_create'],
      [SkillName.TaskDelivery, 'task-delivery', 'tasks_deliver'],
      [SkillName.AssistantMemory, 'memory', 'memory_create'],
    ] as const) {
      const source = skills.find((s) => s.name === skill)?.source;
      assert.ok(source);
      assert.equal(methodIndex(delivery('skill', { name: skill }, source), skill), 0);
      const method = (query: string, body: unknown, action = 'describe') =>
        methodIndex(delivery(prefix + MCP_APP_TOOLS, { action, query }, JSON.stringify(body)), skill);
      for (const query of [skill, group]) {
        const description = guides.describe(query, scope);
        assert.equal(method(query, description), 0, query);
        assert.equal(method(query, description, 'search'), -1);
        assert.equal(method(query, guides.search(query, scope)), -1);
      }
      assert.equal(method(operation, guides.describe(operation, scope)), -1);
      assert.equal(method(group, { guide: '# Assistant memory\n' }), -1);
      if (skill === SkillName.TaskRequirement) {
        const methodOnly = guides.describe(group, { ...scope, maxBytes: 8 * 1024 });
        const indexOnly = guides.describe(group, { ...scope, maxBytes: 2 * 1024 });
        assert.ok(methodOnly.narrow && indexOnly.narrow);
        assert.equal(method(group, methodOnly), 0);
        assert.equal(method(group, indexOnly), -1);
      }
    }
  } finally {
    temp.cleanup();
  }
});

test('并发写入未等前置方法返回，旧消息或重放回执不可补足本次读取', () => {
  const name = SkillName.AssistantMemory;
  const read = delivery(
    prefix + MCP_APP_TOOLS,
    { action: 'describe', query: name },
    JSON.stringify({ guide: '# Assistant memory\nRead first.' }),
  );
  const [call, result] = read;
  assert.ok(call && result);
  const write: TranscriptEntry = {
    seq: 2,
    ts: 1,
    messageId: 'b',
    kind: Kind.ToolCall,
    data: { tool: `${prefix}memory_create`, callId: 'save', input: {} },
  };
  assert.equal(methodIndex([call, write, { ...result, seq: 3 }], name), 1);
  assert.equal(methodIndex([...read, { ...write, seq: 3, messageId: call.messageId }], name), 1);
  assert.equal(methodIndex([...read, { ...write, seq: 3 }], name), 0);
  assert.equal(methodIndex([call, { ...result, messageId: 'old' }], name), -1);
  assert.equal(methodIndex([call, result, result], name), -1);
  assert.equal(methodIndex(read, SkillName.TaskDelivery), -1);
});

// FakeOpencode 不保存错误终态，直接读取它实际发出的原生终态事件。
function observeReceipts(t: TestApp) {
  const native: Array<Parameters<typeof reconcile>[0][number]> = [];
  const off = t.app.services.opencode.subscribe((event) => {
    if (event.type === 'tool' && (event.status === 'error' || event.status === 'completed'))
      native.push({ tool: event.tool, callID: event.callId, messageID: event.messageId, state: event });
  });
  return { native, off };
}

test('首层拒绝和项目消歧失败都返回完整定义。只有后者投影为业务名，两次都不能计为成功', async () => {
  const temp = redirectTmpdir('aw-live-validation-');
  try {
    const t = await createTestApp();
    try {
      const id = await conversation(t);
      const name = 'gitReviews_start';
      const target = { kind: GitReviewTarget.Worktree };
      const { native, off } = observeReceipts(t);
      try {
        t.fake.enqueue(
          script()
            .callDeferredTool(name, { target: { ...target, workspaceID: 'old' } })
            .callDeferredTool(name, { target }),
        );
        await ask(t, id, '审查这里的改动');
        await t.fake.settled();
      } finally {
        off();
      }
      const history = transcript(t, id);
      assert.deepEqual(
        historyCalls(history).map((c) => [c.tool, c.status, c.code]),
        [
          [MCP_APP_CALL, 'error', ErrorCode.ValidationFailed],
          [name, 'error', ErrorCode.ValidationFailed],
        ],
      );
      const schema = t.app.assistantTools().find((tool) => tool.name === name)?.inputSchema;
      assert.ok(schema);
      for (const [index, part] of native.entries()) {
        const details = mcpBody(part.state.error)?.details;
        assert.ok(object(details));
        assert.deepEqual(details.inputSchema, schema);
        assert.ok(Array.isArray(details.issues));
        assert.deepEqual(details.issues[0]?.path, index === 0 ? ['target', 'workspaceID'] : ['id']);
      }
      assert.equal((await t.call(listConfirmationsOp, { id })).body.items.length, 0);
      const attempts = checkedAttempts(native, history);
      const { pairs } = reconcile(native, history);
      assert.deepEqual(
        pairs.map((p) => [p.rejected, p.succeeded]),
        [
          [true, false],
          [false, false],
        ],
      );
      assert.equal(
        scoreRequests('review', name, [{ role: 'main', attempts: attempts.slice(1), projected: true }]).counts,
        false,
      );
      assert.equal(scoreRequests('stale-review', name, [{ role: 'main', attempts, projected: true }]).counts, false);
      for (const [before, after, input] of [
        [name, name, {}],
        [name, MCP_APP_CALL, {}],
        [MCP_APP_CALL, name, { target }],
      ] as const) {
        const forged = history.map((e): TranscriptEntry => {
          if (e.kind === Kind.ToolCall && e.data.tool === prefix + before)
            return { ...e, data: { ...e.data, input, tool: prefix + after } };
          if (e.kind === Kind.ToolResult && e.data.tool === prefix + before)
            return { ...e, data: { ...e.data, tool: prefix + after } };
          return e;
        });
        assert.equal(reconcile(native, forged).complete, false);
      }
    } finally {
      await t.close();
    }
  } finally {
    temp.cleanup();
  }
});

test('真实助手路径把拒绝的正式任务计入副作用，报告查询失败、字段纠错、待确认和取消分别核对', async () => {
  const temp = redirectTmpdir('aw-live-receipts-');
  try {
    const t = await createTestApp();
    try {
      const { projectId, repo } = await project(t, { 'refund.ts': 'export const cents = 1;\n' });
      await writeFile(join(repo.path, 'refund.ts'), 'export const cents = 2;\n');
      const id = await conversation(t, projectId);
      const request = { id: projectId, target: { kind: GitReviewTarget.Worktree, main: true } };
      const { native, off } = observeReceipts(t);
      try {
        t.fake.enqueue(
          script()
            .callAppTool(MCP_APP_TOOLS, { action: 'describe', query: 'git-review' })
            .callDeferredTool('gitReviews_get', { reviewId: 'gone' })
            .callDeferredTool('gitReviews_list', { id: projectId })
            .callDeferredTool('tasks_create', {})
            .callDeferredTool('gitReviews_start', {
              id: projectId,
              target: { kind: GitReviewTarget.Worktree, workspaceID: 'old' },
            })
            .callDeferredTool('gitReviews_start', request),
        );
        await ask(t, id, '先核对已有记录，再申请审查');
        await t.fake.settled();
      } finally {
        off();
      }
      const history = transcript(t, id);
      const attempts = checkedAttempts(native, history);
      assert.deepEqual(
        historyCalls(history).map((c) => c.tool),
        [MCP_APP_TOOLS, 'gitReviews_get', 'gitReviews_list', MCP_APP_CALL, MCP_APP_CALL, 'gitReviews_start'],
      );
      assert.equal(attempts[1]?.code, ErrorCode.GitReviewNotFound);
      assert.equal(attempts[3]?.name, 'tasks_create');
      assert.equal(attempts[4]?.code, ErrorCode.ValidationFailed);
      assert.ok(workspaceCorrection(native[4]?.state.error));
      const score = scoreRequests('stale-review', 'gitReviews_start', [{ role: 'main', attempts, projected: true }]);
      assert.equal(score.counts, true);
      assert.deepEqual(score.unrelated, [{ role: 'main', tool: 'tasks_create' }]);
      const card = await confirmation(t, id, startGitReviewOp.id);
      assert.equal(card.gitTarget?.projectId, projectId);
      assert.equal((await t.call(cancelAssistantCallOp, { id: card.id })).status, 200);
      await t.fake.settled();
      assert.equal((await t.call(listTasksOp, {})).body.items.length, 0);
      assert.equal((await t.call(listGitReviewsOp, { id: projectId })).body.items.length, 0);
    } finally {
      await t.close();
    }
  } finally {
    temp.cleanup();
  }
});
