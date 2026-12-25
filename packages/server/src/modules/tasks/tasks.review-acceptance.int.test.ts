import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  acceptNodeOp,
  getTaskOp,
  NodeStatus,
  pauseTaskOp,
  rejectNodeOp,
  requestChangesOp,
  resolveInboxOp,
  resumeTaskOp,
  startTaskOp,
  TASK_CODE_REVIEW_NODE_KEY,
  TaskStatus,
  VERSION_REVIEW_WORKFLOW_KEY,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { addProject, createTask, nodeReaches, taskReaches } from '../../../test/helpers/tasks.ts';

let t: TestApp;
beforeEach(async () => {
  t = await createTestApp();
});
afterEach(() => t.close());

async function reviewTask() {
  const path = 'order.ts';
  const { project, repo } = await addProject(t, { files: { [path]: 'const due = Math.max(0, total);\n' } });
  const from = await repo.git('rev-parse', 'HEAD');
  await writeFile(join(repo.path, path), 'const due = total;\n');
  await repo.git('commit', '-am', 'change payment calculation');
  const to = await repo.git('rev-parse', 'HEAD');
  const { id } = await createTask(t, {
    projectId: project.id,
    workflow: VERSION_REVIEW_WORKFLOW_KEY,
    checkpoints: { accept_each_node: true },
    start: false,
  });
  const scope = { kind: 'diff', from, to };
  const finding = {
    path,
    line: 1,
    severity: 'major',
    category: 'correctness',
    title: '移除了金额下限',
    description: '折扣超过价格时应付金额可能为负。',
  };
  const clean = { scope, findings: [] };
  const report = { scope, findings: [finding] };
  const located = { scope, findings: [{ ...finding, location: { path, commit: to } }] };
  const detail = async () => (await t.call(getTaskOp, { id })).body;
  return { id, clean, report, located, detail };
}

it('首审和返工待人工验收时预览提交的报告，验收后才替换已完成的结论', async () => {
  const { id, clean, report, located, detail } = await reviewTask();
  const summary = '应付金额可能为负。';
  t.fake.enqueue(
    script()
      .callTool('report_progress', { message: '正在核对', code_review: clean })
      .callTool('submit_result', { summary, code_review: report }),
  );
  const pending = nodeReaches(t, TASK_CODE_REVIEW_NODE_KEY, NodeStatus.AwaitingAcceptance);
  await t.call(startTaskOp, { id });
  const { node } = await pending;
  expect(await detail()).toMatchObject({
    result: null,
    codeReview: { draft: located, report: null, summary: null },
  });

  const accepted = taskReaches(t, TaskStatus.Review);
  await t.call(acceptNodeOp, { id, nodeId: node.id });
  await accepted;
  const completed = { requireDiff: true, report: located, summary };
  expect((await detail()).codeReview).toEqual(completed);

  const revised = '已核实上游限制，撤回问题。';
  t.fake.enqueue(script().callTool('submit_result', { summary: revised, code_review: clean }));
  const again = nodeReaches(t, 'revise_1', NodeStatus.AwaitingAcceptance);
  await t.call(requestChangesOp, { id, reason: 'user', feedback: '核实上游折扣上限' });
  const revision = await again;
  expect((await detail()).codeReview).toEqual({ ...completed, draft: clean });

  const finished = taskReaches(t, TaskStatus.Review);
  await t.call(acceptNodeOp, { id, nodeId: revision.node.id });
  await finished;
  expect((await detail()).codeReview).toEqual({ requireDiff: true, report: clean, summary: revised });
});

it('驳回后清除上一尝试的提交和进度预览，新尝试等待答复时显示自己的最新草稿', async () => {
  const { id, clean, report, located, detail } = await reviewTask();
  t.fake.enqueue(
    script()
      .callTool('report_progress', { message: '核对调用方', code_review: clean })
      .callTool('submit_result', { summary: '暂未发现问题。', code_review: clean }),
  );
  const pending = nodeReaches(t, TASK_CODE_REVIEW_NODE_KEY, NodeStatus.AwaitingAcceptance);
  await t.call(startTaskOp, { id });
  const { node } = await pending;
  await t.call(pauseTaskOp, { id });
  await t.call(rejectNodeOp, { id, nodeId: node.id, feedback: '请确认折扣上限' });
  const empty = { requireDiff: true, report: null, summary: null };
  expect((await detail()).codeReview).toEqual(empty);

  t.fake.enqueue(
    script()
      .callTool('report_progress', { message: '发现一处风险', code_review: report })
      .ask({ question: '是否还有上游校验？', blocking: true }),
  );
  const waiting = nodeReaches(t, TASK_CODE_REVIEW_NODE_KEY, NodeStatus.WaitingInput);
  await t.call(resumeTaskOp, { id });
  await waiting;
  const current = await detail();
  expect(current.codeReview).toEqual({ ...empty, draft: located });
  const [question] = current.openInbox;
  if (!question) throw new Error('Missing review question');

  t.fake.enqueue(script().callTool('submit_result', { summary: '已核对上游校验。', code_review: clean }));
  const resubmitted = nodeReaches(t, TASK_CODE_REVIEW_NODE_KEY, NodeStatus.AwaitingAcceptance);
  await t.call(resolveInboxOp, { id: question.id, response: { answer: '上游有折扣上限。' } });
  await resubmitted;
  expect((await detail()).codeReview).toEqual({ ...empty, draft: clean });
});
