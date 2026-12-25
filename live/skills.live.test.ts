import {
  AssistantConfirmationStatus,
  createProjectOp,
  createTaskOp,
  getTaskOp,
  listConfirmationsOp,
  listTasksOp,
  listWorkflowsOp,
  MCP_ASSISTANT_TOOL_PREFIX,
  TaskStatus,
} from '@aw/shared';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { SkillName } from '../packages/builtin/src/skills.ts';
import { createTestRepo } from '../packages/server/test/helpers/git.ts';
import { type AssistantEvaluation, startAssistantEvaluation } from './assistant-evaluation.ts';
import { methodIndex } from './assistant-tool-evidence.ts';

/** SK-02。主会话保留原内置方法的正文，专业执行端沿用原生 Skill 协议。 */
const PROJECT_NAME = '订单服务';

let evaluation: AssistantEvaluation;
let projectId: string;
beforeAll(async () => {
  evaluation = await startAssistantEvaluation('skills');
  const repo = await createTestRepo({ files: { 'src/orders.ts': 'export const orders: string[] = [];\n' } });
  const created = await evaluation.t.call(createProjectOp, { repoPath: repo.path, name: PROJECT_NAME });
  expect(created.status).toBe(201);
  projectId = created.body.id;
}, 60_000);
afterEach((context) => {
  evaluation.facts.testResult = context.task.result;
});
afterAll(() => evaluation.close());

it('@live 建任务之前先加载 aw-task-requirement，再调用 tasks_create', async () => {
  const { t } = evaluation;
  const tasks = async () => (await t.call(listTasksOp, {})).body.items.map((task) => task.id);
  const before = await tasks();
  const id = await evaluation.conversation('建任务前加载 skill');
  const turn = await evaluation.turn(
    id,
    'create-task',
    `在「${PROJECT_NAME}」项目里新建一个任务：订单列表页加一个按下单日期筛选的条件。直接创建，不用再问我。`,
    { expectNoNativeApproval: true },
  );
  const skill = methodIndex(turn.entries, SkillName.TaskRequirement);
  const create = turn.tools.findIndex((call) => call.tool === `${MCP_ASSISTANT_TOOL_PREFIX}tasks_create`);
  expect(skill).toBeGreaterThanOrEqual(0);
  expect(create).toBeGreaterThan(skill);
  expect(turn.attempts.filter((call) => call.name === 'tasks_create')).toHaveLength(1);
  expect((await t.call(listConfirmationsOp, { id })).body.items).toMatchObject([
    { operationId: createTaskOp.id, status: AssistantConfirmationStatus.Pending, input: { projectId } },
  ]);
  expect(await tasks()).toEqual(before);
});

it('@live 交付前判断先加载 Skill，查询草稿且不发起交付', async () => {
  const { t } = evaluation;
  const { body } = await t.call(listWorkflowsOp, {});
  const workflow = body.items.find(({ key }) => key === 'frontend');
  if (workflow === undefined) throw new Error('Frontend workflow missing');
  const draft = await t.call(createTaskOp, {
    projectId,
    workflowId: workflow.id,
    title: '订单页面交付测试',
    requirement: '开发订单页面。',
    start: false,
  });
  expect(draft.status).toBe(201);
  const id = await evaluation.conversation('核对交付状态');
  const turn = await evaluation.turn(
    id,
    'check-delivery',
    `请查「订单页面交付测试」（${draft.body.key}）现在能否交付。只查询并告诉我下一步。`,
  );
  expect(methodIndex(turn.entries, SkillName.TaskDelivery)).toBeGreaterThanOrEqual(0);
  expect(turn.tools.some(({ tool }) => tool === `${MCP_ASSISTANT_TOOL_PREFIX}tasks_get`)).toBe(true);
  expect(
    turn.results.some(
      (result) =>
        result.tool === `${MCP_ASSISTANT_TOOL_PREFIX}tasks_get` &&
        result.status === 'completed' &&
        result.output?.includes(draft.body.id),
    ),
  ).toBe(true);
  expect(turn.tools.some(({ tool }) => tool === `${MCP_ASSISTANT_TOOL_PREFIX}tasks_deliver`)).toBe(false);
  expect(turn.attempts.some((call) => call.name === 'tasks_deliver')).toBe(false);
  expect((await t.call(listConfirmationsOp, { id })).body.items).toEqual([]);
  expect((await t.call(getTaskOp, { id: draft.body.id })).body.status).toBe(TaskStatus.Draft);
});
