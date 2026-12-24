import { randomUUID } from 'node:crypto';
import {
  cancelTaskOp,
  confirmAssistantCallOp,
  createBatchOp,
  createInitiativeOp,
  createScheduleOp,
  createTeamAnalysesOp,
  DeliveryStrategy,
  DevelopmentRole,
  DevelopmentWorkspaceKind,
  delegateConversationOp,
  ErrorCode,
  getTaskOp,
  InboxKind,
  listConfirmationsOp,
  listProjectsOp,
  listTasksOp,
  openDevelopmentConversationOp,
  PermissionMode,
  setConversationPermissionModeOp,
  TaskStatus,
  TeamPeriod,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { addProject, createTask, inboxOpens, taskReaches, workflowId } from '../../../test/helpers/tasks.ts';

let t: TestApp;
let projectId: string;
let other: string;
let parent: string;
const denied = { isError: true, result: { code: ErrorCode.AssistantDelegationScope } };

beforeEach(async () => {
  t = await createTestApp();
  projectId = (await addProject(t)).project.id;
  other = (await addProject(t)).project.id;
  parent = (
    await t.call(openDevelopmentConversationOp, {
      projectId,
      kind: DevelopmentWorkspaceKind.Direct,
      agentId: DevelopmentRole.Build,
    })
  ).body.id;
  await t.call(setConversationPermissionModeOp, { id: parent, permissionMode: PermissionMode.Full });
});
afterEach(async () => t.close());

async function delegate(actions: ReturnType<typeof script>) {
  await t.fake.settled();
  const start = t.fake.toolCalls.length;
  t.fake.enqueue(actions.text('已核实'));
  const job = await t.call(delegateConversationOp, {
    id: parent,
    requestId: randomUUID(),
    goal: '核对项目对象',
    expected: '给出依据',
    agentId: DevelopmentRole.Build,
    allowWrite: true,
    isolated: true,
  });
  expect(job.status).toBe(201);
  await t.fake.settled();
  const id = job.body.childId;
  return { id, calls: t.fake.toolCalls.slice(start), cards: (await t.call(listConfirmationsOp, { id })).body.items };
}

const draft = (id: string) => createTask(t, { projectId: id, workflow: 'bugfix', start: false });

it('相同项目的草稿沿用原审批，双项目比较、未关联库和待启动任务另验真实目标', async () => {
  const task = { projectId, workflowId: await workflowId(t, 'bugfix'), requirement: '保留独立基准' };
  const { calls, cards } = await delegate(
    script()
      .callAppTool('tasks_create', { ...task, start: false, comparison: { oldProjectId: other } })
      .callAppTool('projects_setDbConnections', { id: projectId, connectionIds: [randomUUID()] })
      .callAppTool('tasks_create', { ...task, start: false })
      .callAppTool('tasks_create', { ...task, start: true }),
  );
  expect(calls).toMatchObject([
    denied,
    denied,
    { isError: false, result: { project: { id: projectId } } },
    { isError: false, result: { status: 'needs_confirmation' } },
  ]);
  expect(cards).toMatchObject([{ operationId: 'tasks.create', input: { projectId, baseBranch: 'main', start: true } }]);
  expect((await t.call(listTasksOp, {})).body.items).toHaveLength(1);
});

it('交付保留任务的基准，项目设置和其他工作区的写入不能借用子会话的完全访问', async () => {
  const mine = await draft(projectId);
  const theirs = await draft(other);
  const strategy = DeliveryStrategy.Squash;
  const { calls, cards } = await delegate(
    script()
      .callAppTool('projects_update', { id: other, name: '不应改名' })
      .callAppTool('tasks_deliver', { id: theirs.id, strategy })
      .callAppTool('projects_update', { id: projectId, name: '待确认' })
      .callAppTool('tasks_deliver', { id: mine.id, strategy })
      .callAppTool('tasks_deliver', { id: mine.id, strategy, targetBranch: 'release' }),
  );
  const pending = { isError: false, result: { status: 'needs_confirmation' } };
  expect(calls).toMatchObject([denied, denied, pending, pending, pending]);
  expect(cards).toHaveLength(3);
  expect(cards.map((card) => card.input)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: projectId, name: '待确认' }),
      { id: mine.id, strategy, targetBranch: 'main' },
      { id: mine.id, strategy, targetBranch: 'release' },
    ]),
  );
});

it('定时计划按持久化项目归属过滤，允许查看本项目、公共模板与前台显式批准的操作', async () => {
  async function schedule(id: string) {
    const response = await t.call(createScheduleOp, {
      projectId: id,
      workflowKey: 'code_review',
      requirement: '检查用例',
      frequency: { kind: 'daily', time: '01:00' },
    });
    expect(response.status).toBe(201);
    return response.body;
  }
  const mine = await schedule(projectId);
  const theirs = await schedule(other);
  const { calls, cards } = await delegate(
    script()
      .callAppTool('schedules_list')
      .callAppTool('schedules_get', { id: mine.id })
      .callAppTool('schedules_get', { id: theirs.id })
      .callAppTool('schedules_run', { id: theirs.id })
      .callAppTool('schedules_pause', { id: mine.id })
      .callAppTool('initiativeTemplates_list'),
  );
  expect(calls).toMatchObject([
    { isError: false, result: { items: [{ id: mine.id }] } },
    { isError: false, result: { id: mine.id } },
    denied,
    denied,
    { isError: false, result: { status: 'needs_confirmation' } },
    {
      isError: false,
      result: { items: expect.arrayContaining([expect.objectContaining({ key: 'design_then_build' })]) },
    },
  ]);
  const [card] = cards;
  if (!card) throw new Error('Missing schedule confirmation');
  expect((await t.call(confirmAssistantCallOp, { id: card.id })).body.result).toMatchObject({
    ok: true,
    output: { id: mine.id },
  });
});

it('批次、需求计划与团队分析的真实 ID 不能绕开所属项目', async () => {
  const review = taskReaches(t, TaskStatus.Review);
  t.fake.enqueue(script().callTool('submit_result', { summary: '检查完毕' }), { title: '代码审查' });
  const batch = await t.call(createBatchOp, {
    projectId: other,
    workflowId: await workflowId(t, 'code_review'),
    requirementTemplate: '审查 {{target}}',
    targets: ['README.md'],
  });
  expect(batch.status).toBe(201);
  await review;
  const design = taskReaches(t, TaskStatus.Review);
  t.fake.enqueue(script().callTool('submit_result', { summary: '建议保留用例' }), { title: '方案设计' });
  const initiative = await t.call(createInitiativeOp, {
    projectId: other,
    templateKey: 'design_then_build',
    requirement: '完善项目测试',
  });
  expect(initiative.status).toBe(201);
  await design;
  const analysis = await t.call(createTeamAnalysesOp, {
    id: other,
    period: TeamPeriod.Last30Days,
    members: ['aw-test@example.com'],
  });
  expect(analysis.status).toBe(201);
  const [member] = analysis.body.items;
  if (!member) throw new Error('Missing team analysis');
  const { calls, cards } = await delegate(
    script()
      .callAppTool('batches_get', { id: batch.body.id })
      .callAppTool('initiatives_get', { id: initiative.body.id })
      .callAppTool('team_analyses_get', { analysisId: member.id })
      .callAppTool('team_analyses_cancel', { analysisId: member.id }),
  );
  expect(calls).toMatchObject([denied, denied, denied, denied]);
  expect(cards).toEqual([]);
});

it('委派按真实项目限制集合、任务与二级对象，独立树仍能查本项目的正式任务', async () => {
  const mine = await draft(projectId);
  const theirs = await draft(other);
  const { calls, cards } = await delegate(
    script()
      .callAppTool('projects_list')
      .callAppTool('tasks_list', { limit: 1 })
      .callAppTool('tasks_get', { id: mine.id })
      .callAppTool('projects_get', { id: other })
      .callAppTool('tasks_list', { projectId: other })
      .callAppTool('tasks_get', { id: theirs.id })
      .callAppTool('tasks_cancel', { id: theirs.id })
      .callAppTool('plans_list', { id: theirs.id })
      .callAppTool('nodes_get', { id: theirs.id, nodeId: 'foreign' })
      .callAppTool('previews_get', { taskId: theirs.id })
      .callAppTool('batches_list', { projectId: other })
      .callAppTool('initiatives_list', { projectId: other })
      .callAppTool('schedules_list', { projectId: other })
      .callAppTool('team_settings_get', { id: other }),
  );
  expect(calls.slice(0, 3)).toMatchObject([
    { isError: false, result: { items: [{ id: projectId }] } },
    { isError: false, result: { items: [{ id: mine.id }], nextCursor: null } },
    { isError: false, result: { id: mine.id } },
  ]);
  expect(calls.slice(3)).toHaveLength(11);
  for (const call of calls.slice(3)) expect(call).toMatchObject(denied);
  expect(cards).toEqual([]);
  expect((await t.call(getTaskOp, { id: theirs.id })).body.status).toBe(theirs.status);
  expect((await t.call(listProjectsOp, {})).body.items).toHaveLength(2);
});

it('批量归档固化子会话项目后需单次批准，且不改变其他项目任务', async () => {
  const mine = await draft(projectId);
  const theirs = await draft(other);
  for (const task of [mine, theirs]) expect((await t.call(cancelTaskOp, { id: task.id })).status).toBe(200);
  const { calls, cards } = await delegate(
    script().callAppTool('tasks_archiveFinished', { projectId: other }).callAppTool('tasks_archiveFinished'),
  );
  expect(calls).toMatchObject([denied, { isError: false, result: { status: 'needs_confirmation' } }]);
  expect(cards).toMatchObject([{ operationId: 'tasks.archiveFinished', input: { projectId } }]);
  const [card] = cards;
  if (!card) throw new Error('Missing scoped confirmation');
  expect((await t.call(confirmAssistantCallOp, { id: card.id, alwaysAllow: true })).status).toBe(400);
  expect((await t.call(confirmAssistantCallOp, { id: card.id })).body.result).toMatchObject({
    ok: true,
    output: { archived: 1 },
  });
  expect((await t.call(getTaskOp, { id: mine.id })).body.archivedAt).not.toBeNull();
  expect((await t.call(getTaskOp, { id: theirs.id })).body.archivedAt).toBeNull();
});

it('项目筛选早于待办排序分页与计数，外项目的执行和待办不能由直接 ID 操作', async () => {
  async function question(id: string) {
    const waiting = inboxOpens(t, InboxKind.Question);
    t.fake.enqueue(script().ask({ question: '确认环境', blocking: true }), { title: '· 定位根因' });
    await createTask(t, { projectId: id, workflow: 'bugfix' });
    return (await waiting).item;
  }
  const mine = await question(projectId);
  const theirs = await question(other);
  const { calls, cards } = await delegate(
    script()
      .callAppTool('inbox_list', { limit: 1 })
      .callAppTool('inbox_count')
      .callAppTool('attempts_get', { id: mine.attemptId })
      .callAppTool('inbox_list', { taskId: theirs.taskId })
      .callAppTool('inbox_list', { attemptId: theirs.attemptId })
      .callAppTool('inbox_dismiss', { id: theirs.id })
      .callAppTool('attempts_get', { id: theirs.attemptId })
      .callAppTool('attempts_abort', { id: theirs.attemptId }),
  );
  expect(calls).toMatchObject([
    { isError: false, result: { items: [{ id: mine.id }], nextCursor: null } },
    { isError: false, result: { blocking: 1 } },
    { isError: false, result: { id: mine.attemptId } },
    denied,
    denied,
    denied,
    denied,
    denied,
  ]);
  expect(cards).toEqual([]);
});
