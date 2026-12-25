import {
  confirmPlanOp,
  ErrorCode,
  getTaskOp,
  NodeKind,
  NodeStatus,
  requestChangesOp,
  retryTaskOp,
  saveDraftPlanOp,
  skipNodeOp,
  TASK_CODE_REVIEW_NODE_KEY,
  TaskStatus,
  VERSION_REVIEW_WORKFLOW_KEY,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { addProject, createTask, taskReaches } from '../../../test/helpers/tasks.ts';

let t: TestApp;
beforeEach(async () => {
  t = await createTestApp();
});
afterEach(() => t.close());

const workflow = VERSION_REVIEW_WORKFLOW_KEY;
const locked = { error: { code: ErrorCode.NodeNotEditable } };

it('调整版本比对计划可以修改审查说明、增加辅助步骤，不能移除主审查或改为验收核验', async () => {
  const { project } = await addProject(t);
  const waiting = taskReaches(t, TaskStatus.PlanReview);
  const { id } = await createTask(t, { projectId: project.id, workflow, checkpoints: { confirm_plan: true } });
  await waiting;
  const { plan } = (await t.call(getTaskOp, { id })).body;
  const review = plan?.graph.nodes.find((node) => node.key === TASK_CODE_REVIEW_NODE_KEY);
  if (!plan || !review) throw new Error('Missing review step');
  const save = (nodes: typeof plan.graph.nodes) =>
    t.call(saveDraftPlanOp, { id, baseVersion: plan.version, graph: { nodes } });
  expect((await save([{ ...review, key: 'audit' }])).body).toMatchObject(locked);
  expect((await save([{ ...review, kind: NodeKind.Verify }])).body).toMatchObject(locked);
  const helper = { ...review, key: 'prepare', title: '核对需求', instructions: '整理审查起点。' };
  const adjusted = await save([
    helper,
    { ...review, instructions: `${review.instructions}\n重点核对金额变更。`, dependsOn: [helper.key] },
  ]);
  expect(adjusted.status).toBe(200);
  t.fake.enqueue(script().hang());
  const confirmed = await t.call(confirmPlanOp, { id, version: plan.version + 1 });
  expect(confirmed.status).toBe(200);
  expect(confirmed.body.nodes.map((node) => node.key)).toEqual([helper.key, review.key]);
  const pending = confirmed.body.nodes.find((node) => node.key === review.key);
  if (!pending) throw new Error('Missing materialized review step');
  expect(pending.status).toBe(NodeStatus.Pending);
  expect((await t.call(skipNodeOp, { id, nodeId: pending.id })).body).toMatchObject(locked);
});

it('版本比对首审和返工失败均不能跳过，重试后提交新范围才交付', async () => {
  const { project, repo } = await addProject(t);
  const from = await repo.git('rev-parse', 'HEAD');
  await repo.git('commit', '--allow-empty', '-m', 'release');
  const to = await repo.git('rev-parse', 'HEAD');
  const error = () => script().error('APIError', 'Bad Gateway');
  t.fake.enqueue(error());
  const failed = taskReaches(t, TaskStatus.Failed);
  const { id } = await createTask(t, { projectId: project.id, workflow });
  await failed;
  const retry = async (kind: NodeKind, summary: string) => {
    const before = (await t.call(getTaskOp, { id })).body;
    const step = before.nodes.find((node) => node.kind === kind && node.status === NodeStatus.Failed);
    if (!step) throw new Error('Missing failed review step');
    expect((await t.call(skipNodeOp, { id, nodeId: step.id })).body).toMatchObject(locked);
    expect((await t.call(getTaskOp, { id })).body.status).toBe(TaskStatus.Failed);
    const code_review = { scope: { kind: 'diff', from, to }, findings: [] };
    t.fake.enqueue(script().callTool('submit_result', { summary, code_review }));
    const ready = taskReaches(t, TaskStatus.Review);
    expect((await t.call(retryTaskOp, { id })).status).toBe(200);
    await ready;
    expect((await t.call(getTaskOp, { id })).body.codeReview).toMatchObject({ summary, report: code_review });
  };
  await retry(NodeKind.Normal, '首次核对完成');
  t.fake.enqueue(error());
  const again = taskReaches(t, TaskStatus.Failed);
  await t.call(requestChangesOp, { id, reason: 'user', feedback: '复核金额是否遗漏' });
  await again;
  await retry(NodeKind.Revise, '已复核金额');
});
