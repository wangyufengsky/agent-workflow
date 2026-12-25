import {
  type AssistantPageRef,
  confirmAssistantCallOp,
  createBatchOp,
  createConversationOp,
  createInitiativeOp,
  createScheduleOp,
  createTaskOp,
  ErrorCode,
  listTasksOp,
  TaskStatus,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { describeTool, pendingApprovals, runDeferredTool } from '../../../test/helpers/assistant-tools.ts';
import { threeCheckouts } from '../../../test/helpers/checkouts.ts';
import { addProject, workflowId } from '../../../test/helpers/tasks.ts';

let t: TestApp;
beforeEach(async () => {
  t = await createTestApp();
});
afterEach(() => t.close());

it('正式工作在补全基准之前核对项目。页面不能替代会话，错名、空值、外项目不转默认目标', async () => {
  const { project } = await addProject(t);
  const { project: other } = await addProject(t);
  const context: AssistantPageRef = { page: 'project', params: { projectId: other.id } };
  const general = (await t.call(createConversationOp, {})).body.id;
  const task = { workflowId: await workflowId(t, 'feature'), requirement: '增加审批', start: false };
  const review = await workflowId(t, 'code_review');
  const targets = [
    { name: 'tasks_create', op: createTaskOp, args: task },
    { name: 'initiatives_create', op: createInitiativeOp, args: { requirement: '分阶段处理' } },
    {
      name: 'batches_create',
      op: createBatchOp,
      args: { workflowId: review, requirementTemplate: '审查 {{target}}', targets: ['src/'] },
    },
    {
      name: 'schedules_create',
      op: createScheduleOp,
      args: {
        workflowKey: 'code_review',
        requirement: '查看退款',
        frequency: { kind: 'weekly', weekdays: [1], time: '02:00' },
      },
    },
  ];
  for (const { name, op, args } of targets) {
    const id = (await t.call(createConversationOp, { projectId: project.id })).body.id;
    const { inputSchema } = await describeTool(t, id, name);
    expect(inputSchema.required ?? [], name).not.toContain('projectId');
    expect(inputSchema.properties?.projectId).toMatchObject({
      type: 'string',
      description: expect.stringContaining('Omit'),
    });
    expect(op.input.safeParse(args).success).toBe(false);
    const missing = await runDeferredTool(t, general, name, args, { context });
    expect(missing).toMatchObject({
      isError: true,
      body: { code: ErrorCode.ValidationFailed, details: { inputSchema, issues: [{ path: ['projectId'] }] } },
    });
    for (const invalid of [
      { projectID: project.id },
      { projectId: '' },
      { projectId: other.id },
      { projectId: 'missing-project' },
    ]) {
      const result = await runDeferredTool(t, id, name, { ...args, ...invalid }, { context });
      expect(result, name).toMatchObject({ isError: true, body: { code: ErrorCode.ValidationFailed } });
    }
    expect(await pendingApprovals(t, id)).toEqual([]);
    const result = await runDeferredTool(t, id, name, args, { context });
    expect(result, name).toMatchObject({ isError: false, body: { status: 'needs_confirmation' } });
    expect(await pendingApprovals(t, id)).toMatchObject([
      { operationId: op.id, input: { projectId: project.id, ...args } },
    ]);
  }
  expect(await pendingApprovals(t, general)).toEqual([]);
  expect((await t.call(listTasksOp, {})).body.items).toEqual([]);
});

it('Build 省略项目后在自己的项目保存唯一草稿，基准仍为项目默认分支，三棵树不变', async () => {
  const { main, a, b, project } = await threeCheckouts(t);
  const before = await Promise.all([main.snapshot(), a.snapshot(), b.snapshot()]);
  const input = { workflowId: await workflowId(t, 'feature'), requirement: '只存草稿', start: false };
  const response = await runDeferredTool(t, b.id, 'tasks_create', input);
  expect(response).toMatchObject({ isError: false, body: { status: 'needs_confirmation' } });
  const [card] = await pendingApprovals(t, b.id);
  if (!card) throw new Error('Missing task confirmation');
  expect(card.input).toMatchObject({ ...input, projectId: project.id, baseBranch: project.defaultBranch });
  const confirmed = await t.call(confirmAssistantCallOp, { id: card.id });
  expect(confirmed.body.result).toMatchObject({
    ok: true,
    output: { status: TaskStatus.Draft, project: { id: project.id }, git: { worktreePath: null } },
  });
  await t.fake.settled();
  expect((await t.call(listTasksOp, {})).body.items).toHaveLength(1);
  expect(await Promise.all([main.snapshot(), a.snapshot(), b.snapshot()])).toEqual(before);
});
