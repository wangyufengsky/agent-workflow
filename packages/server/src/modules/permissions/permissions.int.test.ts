import {
  createConversationOp,
  createTaskOp,
  ErrorCode,
  getConversationOp,
  listInboxOp,
  resolveInboxOp,
  ServerEventType,
  setTaskPermissionModeOp,
  TranscriptEntryKind,
  TranscriptSystemEvent,
} from '@aw/shared';
import { expect, it, vi } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject, createTask, inboxOpens, nodeReaches, workflowId } from '../../../test/helpers/tasks.ts';

it.each([
  ['feature', 'aw-planner'],
  ['bugfix', 'aw-executor'],
  ['code_review', 'aw-reviewer'],
])('完全访问的 %s 工作流允许 %s 运行解释器命令', async (workflow, agent) => {
  const t = await createTestApp();
  try {
    const { project } = await addProject(t, { checkCommand: null });
    const turn = script();
    for (const command of ['bash -c "echo ok"', 'python -c "print(1)"', 'python3 -c "print(1)"']) {
      turn.requestPermission('bash', [command], { command });
    }
    t.fake.enqueue(turn.ask({ question: '下一步检查什么？', blocking: true }), { agent });
    const opened = waitForEvent(t.app.events, ServerEventType.InboxUpdated, ({ item }) => item.status === 'open');
    const task = await t.call(createTaskOp, {
      projectId: project.id,
      workflowId: await workflowId(t, workflow),
      requirement: '检查项目',
      permissionMode: 'full',
    });
    expect(task.status).toBe(201);
    const { item } = await opened;
    expect(item.kind, item.title).toBe('question');
    if (!item.attemptId) throw new Error('Missing question attempt');
    const { entries } = t.app.services.attempts.transcript(item.attemptId, 0);
    expect(entries.filter((e) => e.kind === TranscriptEntryKind.Permission)).toHaveLength(0);
    expect(t.fake.permissionReplies.map((entry) => entry.reply)).toEqual(['once', 'once', 'once']);
  } finally {
    await t.close();
  }
});

it('等待任务审批时切换分支，禁止放行命令，仍可拒绝原请求', async () => {
  const t = await createTestApp();
  try {
    const { project, repo } = await addProject(t);
    t.fake.enqueue(script().requestPermission('bash', ['echo check']).hang(), { title: '定位根因' });
    const permission = inboxOpens(t, 'permission');
    const task = await createTask(t, { projectId: project.id, workflow: 'bugfix' });
    const { item } = await permission;
    const tree = t.app.services.worktrees.findByTask(task.id);
    if (!tree) throw new Error('Missing task checkout');
    await repo.git('-C', tree.path, 'switch', '-c', 'unrelated');
    const allowed = await t.call(resolveInboxOp, { id: item.id, response: { decision: 'once' } });
    expect(allowed.raw.json()).toMatchObject({ error: { code: ErrorCode.AssistantWorkspaceUnavailable } });
    expect(t.fake.permissionReplies).toHaveLength(0);
    expect((await t.call(listInboxOp, { taskId: task.id, status: 'open' })).body.items.map((i) => i.id)).toContain(
      item.id,
    );
    expect((await t.call(resolveInboxOp, { id: item.id, response: { decision: 'reject' } })).status).toBe(200);
    expect(t.fake.permissionReplies.map((r) => r.reply)).toEqual(['reject']);
  } finally {
    await t.close();
  }
});

it('运行中的任务切档仅影响后续请求，保留当前审批卡和对话自己的模式', async () => {
  const t = await createTestApp();
  try {
    const { project } = await addProject(t, { checkCommand: null });
    const chat = (await t.call(createConversationOp, { projectId: project.id })).body;
    t.fake.enqueue(
      script()
        .requestPermission('bash', ['first'])
        .requestPermission('bash', ['next'])
        .callTool('submit_result', { summary: '定位完成' }),
      { title: '定位根因' },
    );
    t.fake.enqueue(script().hang(), { title: '修复' });
    const asked = inboxOpens(t, 'permission');
    const task = await createTask(t, { projectId: project.id, workflow: 'bugfix' });
    const { item } = await asked;
    expect(task.permissionMode).toBe('ask');
    expect((await t.call(setTaskPermissionModeOp, { id: task.id, permissionMode: 'full' })).body.permissionMode).toBe(
      'full',
    );
    expect((await t.call(getConversationOp, { id: chat.id })).body.permissionMode).toBe('ask');
    expect((await t.call(listInboxOp, { taskId: task.id, status: 'open' })).body.items.map((i) => i.id)).toContain(
      item.id,
    );
    const fixing = nodeReaches(t, 'fix', 'running');
    await t.call(resolveInboxOp, { id: item.id, response: { decision: 'once' } });
    await fixing;
    expect(t.fake.permissionReplies.map((r) => r.reply)).toEqual(['once', 'once']);
  } finally {
    await t.close();
  }
});

it('完全访问的原生答复发送失败时保留人工审批，切回询问后继续按次处理', async () => {
  const t = await createTestApp();
  try {
    const { project } = await addProject(t, { checkCommand: null });
    vi.spyOn(t.fake, 'replyPermission').mockRejectedValueOnce(new Error('Test transport failure'));
    t.fake.enqueue(script().requestPermission('bash', ['first']).requestPermission('bash', ['second']).hang(), {
      title: '定位根因',
    });
    const first = inboxOpens(t, 'permission');
    const { body: task } = await t.call(createTaskOp, {
      projectId: project.id,
      workflowId: await workflowId(t, 'bugfix'),
      requirement: '检查项目',
      permissionMode: 'full',
    });
    const { item } = await first;
    if (!item.attemptId) throw new Error('Missing permission attempt');
    const { entries } = t.app.services.attempts.transcript(item.attemptId, 0);
    expect(
      entries.some(
        (e) => e.kind === TranscriptEntryKind.System && e.data.event === TranscriptSystemEvent.AwaitingInput,
      ),
    ).toBe(true);
    await t.call(setTaskPermissionModeOp, { id: task.id, permissionMode: 'ask' });
    const second = inboxOpens(t, 'permission');
    await t.call(resolveInboxOp, { id: item.id, response: { decision: 'once' } });
    expect((await second).item.title).toContain('second');
  } finally {
    await t.close();
  }
});
