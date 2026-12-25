import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AssistantPage,
  AssistantToolName,
  AttemptKind,
  AttemptStatus,
  acceptNodeOp,
  ChangeRequestReason,
  createConversationOp,
  createTaskOp,
  createWorkflowOp,
  EntityKind,
  ErrorCode,
  getAttemptOp,
  getNodeOp,
  getTaskOp,
  InboxKind,
  listCollaborationsOp,
  listTasksOp,
  McpToolName,
  NodeStatus,
  requestChangesOp,
  resolveInboxOp,
  ServerEventType,
  startTaskOp,
  TaskStatus,
  updateWorkflowOp,
  WorkflowDeliverable,
  WorkflowPlanning,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import {
  pendingApprovals,
  requestApproval,
  runAssistantTurn,
  runDeferredTool,
} from '../../../test/helpers/assistant-tools.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject, nodeReaches, taskReaches } from '../../../test/helpers/tasks.ts';
import { runGit } from '../git/index.ts';

let t: TestApp;
let id: string;
let projectId: string;
let directory: string;
const policy = '退款开关默认关闭，需商户申请。';

beforeEach(async () => {
  t = await createTestApp();
  const { project, repo } = await addProject(t, {
    files: { 'policy.md': policy },
    checkCommand: null,
  });
  directory = repo.path;
  projectId = project.id;
  id = (await t.call(createConversationOp, { projectId })).body.id;
});
afterEach(() => t.close());

function definition(roleKey: string) {
  return {
    allowedRoles: [roleKey],
    template: {
      nodes: [{ key: 'refund', title: '修订退款规则', roleKey, instructions: '补齐退款说明', dependsOn: [] }],
    },
    checkpoints: { confirm_plan: false, accept_each_node: false },
    defaultAcceptance: { checks: [], manual: true },
  };
}

it('正式任务沿用原流程角色，主会话只能批准节点和追加修改，不能代交节点产物', async () => {
  const { body: workflow } = await t.call(createWorkflowOp, {
    key: 'refund_policy',
    name: '退款规则',
    planning: WorkflowPlanning.Fixed,
    deliverable: WorkflowDeliverable.CodeChanges,
    definition: definition('developer'),
  });
  const create = await requestApproval(
    t,
    id,
    createTaskOp,
    {
      projectId,
      workflowId: workflow.id,
      requirement: '更新退款说明',
      start: false,
    },
    { text: '创建退款规则任务，先不启动' },
  );
  const task = await create();
  expect(task).toMatchObject({ status: TaskStatus.Draft, workflow: { id: workflow.id, version: 1 } });
  const updated = await t.call(updateWorkflowOp, { id: workflow.id, definition: definition('tester') });
  expect(updated.body).toMatchObject({ version: 2, definition: { template: { nodes: [{ roleKey: 'tester' }] } } });
  const target = { id: task.id };
  const get = async () => (await t.call(getTaskOp, target)).body;
  const start = await requestApproval(t, id, startTaskOp, target, { text: '开始刚才的任务' });
  t.fake.enqueue(script().callTool(McpToolName.GetTaskContext).ask({ question: '适用哪些商户？', blocking: true }), {
    title: '· 修订退款规则',
  });
  const waiting = nodeReaches(t, 'refund', NodeStatus.WaitingInput);
  await start();
  const { node } = await waiting;
  const active = await get();
  const [question] = active.openInbox;
  if (!question || !active.git.worktreePath) throw new Error('Missing active task');
  const worktree = active.git.worktreePath;
  expect(active).toMatchObject({
    workflow: task.workflow,
    status: TaskStatus.Running,
    nodes: [{ id: node.id, roleKey: 'developer' }],
    openInbox: [{ kind: InboxKind.Question, nodeId: node.id }],
  });
  const page = { page: AssistantPage.Task, params: { taskId: task.id, nodeId: node.id } };
  const forged = { summary: '未经节点提交的结果' };
  const denied = await runAssistantTurn(
    t,
    id,
    script().callTool(McpToolName.SubmitResult, forged).callDeferredTool(McpToolName.SubmitResult, forged),
    { text: '检查当前节点', context: page },
  );
  expect(denied).toMatchObject([
    { isError: true, result: { code: ErrorCode.McpAttemptUnresolved } },
    { isError: true, result: { code: ErrorCode.McpToolNotAllowed } },
  ]);
  expect(await pendingApprovals(t, id)).toEqual([]);
  expect(await get()).toEqual(active);

  t.fake.enqueue(
    script().edit('policy.md', '签约商户可申请退款').callTool(McpToolName.SubmitResult, { summary: '已限定签约商户' }),
    { title: '· 修订退款规则' },
  );
  const submitted = nodeReaches(t, 'refund', NodeStatus.AwaitingAcceptance);
  expect((await t.call(resolveInboxOp, { id: question.id, response: { answer: '签约商户' } })).status).toBe(200);
  expect((await submitted).node.id).toBe(node.id);
  const step = { ...target, nodeId: node.id };
  const accept = await requestApproval(t, id, acceptNodeOp, step, { text: '批准刚才的节点', context: page });
  expect((await t.call(getNodeOp, step)).body.status).toBe(NodeStatus.AwaitingAcceptance);
  const review = taskReaches(t, TaskStatus.Review);
  const approved = await accept();
  await review;
  expect(approved).toMatchObject({
    id: node.id,
    taskId: task.id,
    status: NodeStatus.Done,
    result: { summary: '已限定签约商户' },
    attempts: [{ id: question.attemptId, status: AttemptStatus.Succeeded }],
  });
  const feedback = '注明默认关闭';
  const revise = await requestApproval(
    t,
    id,
    requestChangesOp,
    { ...target, reason: ChangeRequestReason.User, feedback },
    { text: '再改一次，注明默认关闭', context: page },
  );
  const revised = '退款默认关闭，签约商户可申请开启';
  t.fake.enqueue(
    script()
      .callTool(McpToolName.GetTaskContext)
      .edit('policy.md', revised)
      .callTool(McpToolName.SubmitResult, { summary: '已注明默认关闭' }),
    { title: '· 按反馈修改' },
  );
  const reviewed = taskReaches(t, TaskStatus.Review);
  expect(await revise()).toMatchObject({
    id: task.id,
    status: TaskStatus.Running,
    plan: { version: 2, feedback },
  });
  await reviewed;
  const final = await get();
  expect(final).toMatchObject({
    status: TaskStatus.Review,
    workflow: task.workflow,
    git: active.git,
    nodes: [
      { id: node.id, status: NodeStatus.Done, roleKey: 'developer' },
      { key: 'revise_1', status: NodeStatus.Done, roleKey: 'developer', dependsOn: ['refund'] },
    ],
    result: {
      files: [{ path: 'policy.md' }],
      nodeSummaries: [{ summary: '已限定签约商户' }, { summary: '已注明默认关闭' }],
    },
  });
  for (const item of final.nodes) {
    const detail = (await t.call(getNodeOp, { ...target, nodeId: item.id })).body;
    const [attempt] = detail.attempts;
    if (!attempt) throw new Error('Missing execution attempt');
    const { body } = await t.call(getAttemptOp, { id: attempt.id });
    expect(body).toMatchObject({
      taskId: task.id,
      nodeId: item.id,
      kind: AttemptKind.Execute,
      directory: active.git.worktreePath,
    });
    expect(
      t.fake.toolCalls.filter((c) => c.sessionId === body.opencodeSessionId && c.name === McpToolName.GetTaskContext),
    ).toMatchObject([
      { isError: false, result: { task: { key: task.key }, node: { key: item.key, role: item.roleKey } } },
    ]);
    expect(
      t.fake.toolCalls.filter((c) => c.sessionId === body.opencodeSessionId && c.name === McpToolName.SubmitResult),
    ).toMatchObject([{ isError: false, result: { accepted: true } }]);
  }
  const git = async (...args: string[]) => (await runGit(args, { cwd: worktree })).stdout;
  expect(await git('rev-parse', 'HEAD^')).toBe(approved.commitSha);
  expect(await git('show', 'HEAD^:policy.md')).toBe('签约商户可申请退款');
  expect(await git('show', 'HEAD:policy.md')).toBe(revised);
  expect(await readFile(join(worktree, 'policy.md'), 'utf8')).toBe(revised);
  expect(await readFile(join(directory, 'policy.md'), 'utf8')).toBe(policy);
  const links = async () => (await t.call(listCollaborationsOp, { id })).body.items;
  const before = await links();
  expect(before).toMatchObject([{ kind: EntityKind.Task, id: task.id, status: TaskStatus.Review }]);
  for (let i = 0; i < 2; i++) {
    const navigated = waitForEvent(t.app.events, ServerEventType.AssistantNavigate);
    expect(await runDeferredTool(t, id, AssistantToolName.OpenPage, page)).toMatchObject({ body: { opened: true } });
    expect(await navigated).toEqual({ conversationId: id, target: page });
  }
  expect(await links()).toEqual(before);
  expect(await get()).toEqual(final);
  expect((await t.call(listTasksOp, {})).body.items).toMatchObject([{ id: task.id }]);
});
