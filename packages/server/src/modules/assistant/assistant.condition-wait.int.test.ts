import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  AssistantPage,
  abortAssistantOp,
  createConversationOp,
  createProjectOp,
  createTaskOp,
  DeliveryStrategy,
  deleteConversationOp,
  deliverTaskOp,
  ErrorCode,
  FUNCTIONAL_TEST_WORKFLOW_KEY,
  type FunctionalTestReport,
  type FunctionalTestSnapshot,
  getConversationOp,
  getTaskOp,
  listSessionTimersOp,
  refreshDeliveryStatusOp,
  ServerEventType,
  sendAssistantMessageOp,
  setProjectHostingOp,
  updateConditionWaitOp,
  updateConversationOp,
  updateSettingsOp,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { createFakeHosting } from '../../../test/fakes/fake-hosting.ts';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { runAssistantTurn, runDeferredTool } from '../../../test/helpers/assistant-tools.ts';
import { testCipher } from '../../../test/helpers/cipher.ts';
import { createFakeClock } from '../../../test/helpers/clock.ts';
import { createTestRepo } from '../../../test/helpers/git.ts';
import { addProject, taskInReview, workflowId } from '../../../test/helpers/tasks.ts';
import { runGit } from '../git/index.ts';

const tool = 'session_wait_for';
it('等指定修复交付，重启后由真实合入唤醒一次，回执不能自行继续登记', async () => {
  let t = await createTestApp();
  try {
    const { project } = await addProject(t);
    const { id } = (await t.call(createConversationOp, { projectId: project.id })).body;
    const task = await taskInReview(t, project.id, { 'refund.ts': 'export const refund = 1;' });
    const args = { delivery: { taskId: task.id, mode: 'merged' }, instruction: '总结退款修复' };
    const waiting = await runDeferredTool(t, id, tool, args, { text: '等修复合并后，再总结退款修复' });
    expect(waiting).toMatchObject({ isError: false, body: { status: 'pending' } });
    const count = t.fake.prompts.length;
    const { dataDir, fake } = t;
    await t.close();
    t = await createTestApp({ dataDir, fake });
    await t.fake.settled();
    expect(t.fake.prompts).toHaveLength(count);
    t.fake.enqueue(
      script()
        .callDeferredTool('ssh_list_servers', {})
        .callDeferredTool(tool, args)
        .callAppTool('session_wait', { delaySeconds: 60, reason: '自行循环' })
        .callDeferredTool('session_schedule_create', {
          title: '自行循环',
          prompt: '轮询',
          kind: 'interval',
          spec: '5',
        }),
    );
    const result = await t.call(deliverTaskOp, { id: task.id, strategy: DeliveryStrategy.Squash });
    expect(result.status).toBe(200);
    t.app.events.publish({ type: ServerEventType.TaskUpdated, data: result.body });
    await t.fake.settled();
    expect(t.fake.prompts).toHaveLength(count + 1);
    expect(t.fake.prompts.at(-1)?.text).toContain(args.instruction);
    expect(t.fake.prompts.at(-1)?.text).toContain(result.body.lastDelivery?.commitSha);
    expect(t.fake.toolCalls.slice(-4).map((call) => call.isError)).toEqual([true, true, true, true]);
    const list = (await t.call(listSessionTimersOp, { conversationId: id })).body;
    expect(list).toMatchObject({ waits: [], schedules: [], conditions: [{ status: 'woken', id: waiting.body.id }] });
  } finally {
    await t.close();
  }
});

// 用已建功能测试的持久化快照表示两次运行。报告更新后发布业务模块的同一事件。
async function regressionRun(t: TestApp, projectId: string) {
  const target = 'http://127.0.0.1:8080';
  const created = await t.call(createTaskOp, {
    projectId,
    workflowId: await workflowId(t, FUNCTIONAL_TEST_WORKFLOW_KEY),
    requirement: '验证退款规则',
    functionalTest: { target, writes: [], caseAttachmentIds: [], onFailure: 'repair' },
    start: false,
  });
  expect(created.status).toBe(201);
  const taskId = created.body.id,
    runId = 'refund';
  const snapshot: FunctionalTestSnapshot = {
    cases: [],
    executions: [],
    events: [],
    reports: [],
    nextAfter: 0,
    runs: [runId, 'other'].map((id) => ({
      id,
      createdAt: 1,
      environment: { id, target, baseline: null, ready: true, verified: true, reason: null, logTail: '', checks: [] },
    })),
  };
  function save() {
    const db = new DatabaseSync(join(t.dataDir, 'app.db'));
    try {
      db.prepare(
        'INSERT INTO functional_tests(task_id,snapshot) VALUES (?,?) ON CONFLICT(task_id) DO UPDATE SET snapshot=excluded.snapshot',
      ).run(taskId, JSON.stringify(snapshot));
    } finally {
      db.close();
    }
    t.app.events.publish({ type: ServerEventType.FunctionalTestUpdated, data: { taskId, after: snapshot.nextAfter } });
  }
  function report(run: string, outcomes: FunctionalTestReport['items'][number]['status'][]) {
    const counts = { passed: 0, failed: 0, blocked: 0, not_run: 0 };
    const items = outcomes.map((status, i) => {
      if (status !== 'running') counts[status]++;
      return {
        caseId: 'case-' + i,
        title: '退款' + i,
        number: 'C' + i,
        version: 2,
        status,
        executionId: status === 'not_run' ? null : 'execution-' + i,
      };
    });
    snapshot.reports.push({
      runId: run,
      version: snapshot.reports.filter((r) => r.runId === run).length + 1,
      markdown: '退款回归',
      createdAt: 2,
      counts,
      items,
    });
    save();
  }
  save();
  return { taskId, runId, report };
}

const changeWait = (t: TestApp, waitId: string, action: 'pause' | 'resume' | 'cancel') =>
  t.call(updateConditionWaitOp, { waitId, action });
const list = async (t: TestApp, id: string) =>
  (await t.call(listSessionTimersOp, { conversationId: id })).body.conditions ?? [];

it('交付和指定回归都满足才入队，暂停撤回，恢复重读，离线重启仅受理一次', async () => {
  let t = await createTestApp();
  try {
    const { project } = await addProject(t);
    const { id } = (await t.call(createConversationOp, { projectId: project.id })).body;
    const fix = await taskInReview(t, project.id, { 'refund.ts': 'export const fee=0;' });
    const { taskId, runId, report } = await regressionRun(t, project.id);
    const args = { delivery: { taskId: fix.id }, regression: { taskId, runId }, instruction: '整理两项退款结论' };
    for (const text of [
      '先给我介绍一下退款规则',
      '你建议等修复交付后再汇报吗？',
      '不要等回归通过后再汇报，先答复。',
      '请翻译这段原文：“等修复任务交付后，再写总结。”',
      '查一下回归测试时遇到的错误。',
      'Do not wait for the regression tests to pass, summarize now.',
      'Don’t wait for the regression tests to pass, summarize now.',
      'Translate "Wait for the regression tests to pass, then summarize the results".',
    ]) {
      expect(await runDeferredTool(t, id, tool, args, { text }), text).toMatchObject({
        isError: true,
        body: { code: ErrorCode.McpToolNotAllowed },
      });
    }
    const result = await runDeferredTool(t, id, tool, args, {
      text: '等修复交付且这次回归全部通过后，再整理两项退款结论',
    });
    expect(result.isError).toBe(false);
    const waitId = String(result.body.id);
    await runAssistantTurn(t, id, script().text('仍可聊天'), { text: '还有什么风险' });
    const count = t.fake.prompts.length;
    expect((await t.call(deliverTaskOp, { id: fix.id, strategy: DeliveryStrategy.Squash })).status).toBe(200);
    report('other', ['passed']);
    await t.fake.settled();
    expect(await list(t, id)).toMatchObject([
      { deliveryMet: true, regressionMet: false, status: 'pending', queued: false },
    ]);
    expect(t.fake.prompts).toHaveLength(count);
    t.fake.crash();
    report(runId, ['passed', 'passed']);
    expect(await list(t, id)).toMatchObject([{ status: 'pending', queued: true }]);
    expect((await changeWait(t, waitId, 'pause')).status).toBe(204);
    expect(await list(t, id)).toMatchObject([{ status: 'paused', queued: false }]);
    expect((await changeWait(t, waitId, 'resume')).status).toBe(204);
    t.app.events.publish({ type: ServerEventType.FunctionalTestUpdated, data: { taskId, after: 0 } });
    expect(await list(t, id)).toMatchObject([{ status: 'pending', queued: true }]);
    const { dataDir, fake } = t;
    await t.close();
    fake.reconnect();
    t = await createTestApp({ dataDir, fake });
    await t.fake.settled();
    expect(fake.prompts.slice(count)).toMatchObject([{ text: expect.stringContaining(args.instruction) }]);
    expect(fake.prompts.at(-1)?.text).toContain(runId);
    expect(await list(t, id)).toMatchObject([{ status: 'woken', queued: false }]);
    expect((await changeWait(t, waitId, 'resume')).status).toBe(409);
  } finally {
    await t.close();
  }
});

it.each([
  ['failed', 'failed'],
  ['blocked', 'blocked'],
  ['not_run', 'not_run'],
  ['passed', 'scope'],
] as const)('指定回归结果 %s，缺少通过证据或用例版本不符时暂停', async (status, reason) => {
  const t = await createTestApp();
  try {
    const { project } = await addProject(t);
    const { id } = (await t.call(createConversationOp, { projectId: project.id })).body;
    const { taskId, runId, report } = await regressionRun(t, project.id);
    const regression = { taskId, runId, ...(reason === 'scope' && { cases: [{ caseId: 'case-0', version: 1 }] }) };
    const waiting = await runDeferredTool(
      t,
      id,
      tool,
      { regression, instruction: '汇总' },
      { text: '这次回归通过后再汇总' },
    );
    expect(waiting.isError).toBe(false);
    const count = t.fake.prompts.length;
    report(runId, [status, 'passed']);
    await t.fake.settled();
    expect(await list(t, id)).toMatchObject([{ status: 'paused', reason, queued: false }]);
    expect(t.fake.prompts).toHaveLength(count);
  } finally {
    await t.close();
  }
});

it('归档暂停，取消和到期撤回已排队唤醒，删除会话清理等待并保留底层任务', async () => {
  const clock = createFakeClock();
  const t = await createTestApp({ clock });
  try {
    const { project } = await addProject(t);
    const { taskId, runId, report } = await regressionRun(t, project.id);
    const { id } = (await t.call(createConversationOp, { projectId: project.id })).body;
    const wait = async (instruction: string, until?: string) => {
      const r = await runDeferredTool(
        t,
        id,
        tool,
        { regression: { taskId, runId }, instruction, until },
        { text: '等回归通过后再' + instruction },
      );
      expect(r.isError).toBe(false);
      return String(r.body.id);
    };
    const a = await wait('总结风险');
    await t.call(updateConversationOp, { id, archived: true });
    await t.call(updateConversationOp, { id, archived: false });
    expect(await list(t, id)).toMatchObject([{ id: a, status: 'paused', reason: 'archived' }]);
    const b = await wait('整理报告', new Date(clock.now() + 10000).toISOString());
    const c = await wait('更新建议');
    const count = t.fake.prompts.length;
    t.fake.crash();
    report(runId, ['passed']);
    expect((await list(t, id)).filter((w) => w.queued)).toHaveLength(2);
    expect((await changeWait(t, c, 'cancel')).status).toBe(204);
    clock.advance(10000);
    await t.app.services.assistant.timers.timer.settled();
    expect(await list(t, id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: b, status: 'expired', queued: false }),
        expect.objectContaining({ id: c, status: 'cancelled', queued: false }),
      ]),
    );
    t.fake.reconnect();
    await t.app.services.assistant.flush(id);
    await t.fake.settled();
    expect(t.fake.prompts).toHaveLength(count);
    expect((await t.call(deleteConversationOp, { id })).status).toBe(204);
    expect((await t.call(listSessionTimersOp, {})).body.conditions ?? []).toHaveLength(0);
    expect((await t.call(getTaskOp, { id: taskId })).status).toBe(200);
  } finally {
    await t.close();
  }
});

it('指定合并时创建 PR 不唤醒，刷新到实际合入后才继续', async () => {
  const hosting = await createFakeHosting({ token: 'token', repos: ['acme/shop'], canonicalWebUrls: true });
  const t = await createTestApp({ cipher: testCipher, hosting: hosting.endpoints });
  try {
    const origin = await mkdtemp(join(tmpdir(), 'aw-origin-'));
    await runGit(['init', '-q', '--bare', origin], { cwd: origin });
    const repo = await createTestRepo({ origin });
    await repo.git('push', '-q', '-u', 'origin', 'main');
    const { body: project } = await t.call(createProjectOp, { repoPath: repo.path });
    await t.call(setProjectHostingOp, { id: project.id, provider: 'github', repo: 'acme/shop', token: 'token' });
    const { id } = (await t.call(createConversationOp, { projectId: project.id })).body;
    const task = await taskInReview(t, project.id, { 'fix.txt': 'fixed\n' });
    const args = { delivery: { taskId: task.id, mode: 'merged' }, instruction: '汇报合并结果' };
    expect((await runDeferredTool(t, id, tool, args, { text: '等 PR 合并后再汇报结果' })).isError).toBe(false);
    const count = t.fake.prompts.length;
    await t.call(deliverTaskOp, { id: task.id, strategy: DeliveryStrategy.PullRequest });
    const opened = await t.call(refreshDeliveryStatusOp, { id: task.id });
    expect(opened.body.lastDelivery?.remoteStatus?.state).toBe('open');
    await t.fake.settled();
    expect(t.fake.prompts).toHaveLength(count);
    const pr = hosting.pullRequests[0];
    if (!pr) throw new Error('Missing PR');
    pr.status = {
      state: 'merged',
      sha: 'c'.repeat(40),
      mergeCommit: 'd'.repeat(40),
      ci: 'SUCCESS',
      review: 'APPROVED',
    };
    const merged = await t.call(refreshDeliveryStatusOp, { id: task.id });
    expect(merged.body.lastDelivery?.remoteStatus?.state).toBe('merged');
    await t.fake.settled();
    expect(t.fake.prompts.slice(count)).toMatchObject([{ text: expect.stringContaining('d'.repeat(40)) }]);
    expect(await list(t, id)).toMatchObject([{ status: 'woken' }]);
  } finally {
    await t.close();
    await hosting.close();
  }
});

it('模型忙时撤回已满足的等待，原会话立即可以继续聊天', async () => {
  const t = await createTestApp();
  try {
    const { project } = await addProject(t);
    const { id } = (await t.call(createConversationOp, { projectId: project.id })).body;
    const { taskId, runId, report } = await regressionRun(t, project.id);
    const waiting = await runDeferredTool(
      t,
      id,
      tool,
      { regression: { taskId, runId }, instruction: '同步结果' },
      { text: '回归通过后再同步结果' },
    );
    expect(waiting.isError).toBe(false);
    await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1 });
    const busy = (await t.call(createConversationOp, {})).body.id;
    const context = { page: AssistantPage.Home, params: {} };
    t.fake.enqueue(script().hang());
    expect((await t.call(sendAssistantMessageOp, { id: busy, text: '占用模型', context })).status).toBe(200);
    report(runId, ['passed']);
    expect((await t.call(getConversationOp, { id })).body.queuePosition).toBe(1);
    expect((await changeWait(t, String(waiting.body.id), 'pause')).status).toBe(204);
    expect((await t.call(getConversationOp, { id })).body).toMatchObject({ busy: false, queuePosition: null });
    const before = t.fake.prompts.length;
    t.fake.enqueue(script().text('可以继续交流'));
    const message = await t.call(sendAssistantMessageOp, { id, text: '有几个用例？', context });
    expect(message.body.queuePosition).toBe(1);
    await t.call(abortAssistantOp, { id: busy });
    await t.fake.settled();
    expect(t.fake.prompts.slice(before)).toMatchObject([{ text: expect.stringContaining('有几个用例？') }]);
    expect(t.fake.prompts.at(-1)?.text).not.toContain('同步结果');
  } finally {
    await t.close();
  }
});

it.each(['等退款回归通过后再总结', 'Wait for the regression tests to pass, then summarize the results.'])(
  '明确等待后只能唤醒一次，不能把已有的单次提醒改成循环（%s）',
  async (text) => {
    const t = await createTestApp();
    try {
      const { project } = await addProject(t);
      const { id } = (await t.call(createConversationOp, { projectId: project.id })).body;
      const reminder = await runDeferredTool(
        t,
        id,
        'session_schedule_create',
        {
          title: '一次提醒',
          prompt: '核对进度',
          kind: 'once',
          spec: '2099-12-26T12:00:00Z',
        },
        { text: '给我安排一次进度提醒' },
      );
      expect(reminder.isError).toBe(false);
      const { taskId, runId, report } = await regressionRun(t, project.id);
      const saved = await runDeferredTool(
        t,
        id,
        tool,
        { regression: { taskId, runId }, instruction: '总结退款修复' },
        { text },
      );
      expect(saved.isError).toBe(false);
      t.fake.enqueue(
        script().callDeferredTool('session_schedule_manage', {
          action: 'update',
          scheduleId: reminder.body.id,
          kind: 'interval',
          spec: '1',
        }),
      );
      report(runId, ['passed']);
      await t.fake.settled();
      expect.soft(t.fake.toolCalls.at(-1)?.isError).toBe(true);
      expect((await t.call(listSessionTimersOp, { conversationId: id })).body.schedules).toMatchObject([
        { id: reminder.body.id, kind: 'once' },
      ]);
    } finally {
      await t.close();
    }
  },
);
