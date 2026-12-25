import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadBuiltinWorkflows, SkillName } from '@aw/builtin';
import {
  createWorkflowOp,
  decideRequirementOp,
  ErrorCode,
  getRequirementsOp,
  getTaskOp,
  NodeKind,
  NodeStatus,
  replaceRequirementsOp,
  requestChangesOp,
  resolveInboxOp,
  skipNodeOp,
  startTaskOp,
  TASK_CODE_REVIEW_NODE_KEY,
  TaskStatus,
  updateWorkflowOp,
  VERSION_REVIEW_WORKFLOW_KEY,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { addProject, createTask, nodeReaches, taskReaches } from '../../../test/helpers/tasks.ts';
import { loadConfig } from '../../core/config.ts';

let t: TestApp;
beforeEach(async () => {
  t = await createTestApp();
});
afterEach(() => t.close());

it('拒绝越出审查范围的定位，并将删除行固定到当时的旧提交', async () => {
  const path = 'check.ts';
  const { project, repo } = await addProject(t, { files: { [path]: 'export const allowed = checkRole();\n' } });
  const from = await repo.git('rev-parse', 'HEAD');
  await writeFile(join(repo.path, path), 'export const allowed = true;\n');
  await repo.git('commit', '-am', 'removed checks');
  const to = await repo.git('rev-parse', 'HEAD');
  const finding = {
    path,
    title: '权限检查丢失',
    severity: 'blocker',
    category: 'security',
    description: '调用方可能访问未授权的数据。',
    line: 1,
    side: 'old',
  };
  const submit = (override: object) => ({
    summary: '权限规则被改动。',
    code_review: { scope: { kind: 'diff', from, to }, findings: [{ ...finding, ...override }] },
  });
  const task = await createTask(t, { projectId: project.id, workflow: 'code_review', start: false });
  t.fake.enqueue(
    script()
      .callTool('submit_result', submit({ path: 'README.md' }))
      .callTool('submit_result', submit({ line: 99 }))
      .callTool('submit_result', submit({})),
    { title: '· 代码审查', directory: `/${task.key}` },
  );
  const ready = taskReaches(t, TaskStatus.Review);
  await t.call(startTaskOp, { id: task.id });
  await ready;
  expect(t.fake.prompts[0]?.text).toContain(SkillName.CodeReview);
  expect(t.fake.toolCalls.filter((call) => call.isError).map((call) => call.result)).toMatchObject([
    {
      code: ErrorCode.GitReviewFindingsInvalid,
      guide: { tool: 'submit_result', example: { code_review: { scope: { kind: 'diff', from, to } } } },
    },
    { code: ErrorCode.GitReviewFindingsInvalid },
  ]);
  expect((await t.call(getTaskOp, { id: task.id })).body.codeReview).toMatchObject({
    report: { scope: { kind: 'diff', from, to }, findings: [{ ...finding, location: { commit: from, path } }] },
  });

  // A user conclusion about the first report does not verify the revised report at the same commit.
  const checklist = await t.call(replaceRequirementsOp, {
    id: task.id,
    items: [{ title: '复核权限影响', expected: '逐条确认', verification: { kind: 'manual' } }],
  });
  const item = checklist.body.items[0];
  if (item === undefined) throw new Error('Expected a checklist item');
  const checked = await t.call(decideRequirementOp, {
    id: task.id,
    itemId: item.id,
    conclusion: 'pass',
    note: '已确认首版。',
  });
  expect(checked.body.items[0]?.status).toBe('passed');
  t.fake.enqueue(script().callTool('submit_result', { summary: '请人工核对修订后的报告。' }), {
    title: '· 核验验收清单',
    directory: `/${task.key}`,
  });
  t.fake.enqueue(
    script()
      .callTool('submit_result', {
        summary: '重新核对后撤回误报。',
        code_review: { scope: { kind: 'diff', from, to }, findings: [] },
      })
      .callTool('submit_result', { summary: '旧版兼容总结' }),
    { title: '· 按反馈修改', directory: `/${task.key}` },
  );
  const revised = taskReaches(t, TaskStatus.Review);
  const response = await t.call(requestChangesOp, {
    id: task.id,
    reason: 'user',
    feedback: '重新核对权限规则和上下文。',
  });
  expect(response.status).toBe(200);
  await revised;
  const revisedSession = t.fake.sessions.find(({ title }) => title.includes('· 按反馈修改'));
  expect(revisedSession?.agent).toBe('aw-reviewer');
  const revision = (await t.call(getTaskOp, { id: task.id })).body;
  // 主会话回传使用任务结果摘要。保留本次结论和核验意见，不能引用已撤回的初稿。
  expect(revision.result?.summary).toContain('重新核对后撤回误报。');
  expect(revision.result?.summary).toContain('请人工核对修订后的报告。');
  expect(revision.result?.summary).not.toContain('权限规则被改动。');
  expect(revision.codeReview).toEqual({
    summary: '重新核对后撤回误报。',
    report: { scope: { kind: 'diff', from, to }, findings: [] },
  });
  const requirements = (await t.call(getRequirementsOp, { id: task.id })).body;
  expect(requirements.commitSha).toBe(checked.body.commitSha);
  expect(requirements.items[0]?.status).toBe('stale');
});

it('安全审查接受经过 Git 核对的整仓行内发现', async () => {
  const path = 'order.ts';
  const { project, repo } = await addProject(t, { files: { [path]: 'const order = 0;\n' } });
  const commit = await repo.git('rev-parse', 'HEAD');
  const scope = { kind: 'files', commit, directory: '' };
  const finding = {
    severity: 'minor',
    category: 'correctness',
    path,
    line: 1,
    title: '订单值固定',
    description: '订单值写死。',
  };
  const report = { scope, findings: [finding] };
  const task = await createTask(t, { projectId: project.id, workflow: 'security_review', start: false });
  t.fake.enqueue(
    script()
      .callTool('report_progress', { message: '检查订单', code_review: report })
      .callTool('submit_result', { summary: '检查完成。', code_review: report }),
  );
  const ready = taskReaches(t, TaskStatus.Review);
  await t.call(startTaskOp, { id: task.id });
  await ready;
  expect(t.fake.prompts[0]?.text).toContain(SkillName.CodeReview);
  expect((await t.call(getTaskOp, { id: task.id })).body.codeReview?.report?.findings[0]).toMatchObject({
    line: 1,
    location: { path, commit },
  });
});

it('版本比对从另一分支审查到任务基准，整仓、错终点及缺失的报告均不能结案', async () => {
  const path = 'order.ts';
  const { project, repo } = await addProject(t, { files: { [path]: 'const due = total;\n' } });
  const to = await repo.git('rev-parse', 'HEAD');
  await repo.git('checkout', '-qb', 'previous');
  await writeFile(join(repo.path, path), 'const due = total < 0 ? 0 : total;\n');
  await repo.git('commit', '-am', 'initial bound');
  const earlier = await repo.git('rev-parse', 'HEAD');
  await writeFile(join(repo.path, path), 'const due = Math.max(0, total);\n');
  await repo.git('commit', '-am', 'enforce lower bound');
  const from = await repo.git('rev-parse', 'HEAD');
  await repo.git('checkout', 'main');
  const task = await createTask(t, {
    projectId: project.id,
    workflow: VERSION_REVIEW_WORKFLOW_KEY,
    requirement: '与 previous 分支比较',
    start: false,
  });
  const files = { scope: { kind: 'files', commit: to, directory: '' }, findings: [] };
  const reversed = { scope: { kind: 'diff', from: to, to: from }, findings: [] };
  const scope = { kind: 'diff', from, to };
  const other = { scope: { ...scope, from: earlier }, findings: [] };
  const missing = { scope: { ...scope, from: 'f'.repeat(40) }, findings: [] };
  const finding = {
    path,
    line: 1,
    side: 'old',
    severity: 'major',
    category: 'correctness',
    title: '删除了金额下限',
    description: '优惠额超出总价时应归零。',
  };
  const report = { scope, findings: [finding] };
  const summary = '金额下限发生变化。';
  t.fake.enqueue(
    script()
      .callTool('get_submission_guide', {})
      .callTool('report_progress', { message: '核对起点' })
      .callTool('report_progress', { message: '审查中', code_review: files })
      .callTool('report_progress', { message: '审查中', code_review: reversed })
      .callTool('submit_result', { code_review: missing })
      .callTool('get_submission_guide', {})
      .callTool('submit_result', { summary, code_review: missing })
      .callTool('get_submission_guide', {})
      .callTool('submit_result', { summary })
      .callTool('submit_result', { summary, code_review: { scope, findings: [{ ...finding, path: 'README.md' }] } })
      .callTool('submit_result', { code_review: missing })
      .callTool('get_submission_guide', {})
      .callTool('report_progress', { message: '审查中', code_review: report })
      .callTool('get_submission_guide', {})
      // 改换起点后只有定位出错，独立纠错和即时拒绝一致。再保存原范围时以新草稿为准。
      .callTool('submit_result', { summary, code_review: { ...other, findings: [{ ...finding, line: 999 }] } })
      .callTool('get_submission_guide', {})
      .callTool('report_progress', { message: '重新确认起点', code_review: report })
      .callTool('get_submission_guide', {})
      .callTool('submit_result', { summary, code_review: files })
      .callTool('get_submission_guide', {})
      .callTool('submit_result', { summary, code_review: reversed })
      .callTool('submit_result', { summary, code_review: { scope, findings: [{ ...finding, path: 'README.md' }] } })
      .callTool('submit_result', { summary, code_review: report }),
  );
  const ready = taskReaches(t, TaskStatus.Review);
  await t.call(startTaskOp, { id: task.id });
  await ready;
  await t.fake.settled();
  expect(t.fake.prompts[0]?.text).toContain(SkillName.CodeReview);
  const guide = {
    required: expect.arrayContaining(['code_review']),
    example: { code_review: { scope: { kind: 'diff', from: expect.stringMatching(/^<.+>$/), to } } },
  };
  const rejected = { isError: true, result: { code: ErrorCode.GitReviewFindingsInvalid } };
  const correction = { isError: true, result: { code: ErrorCode.GitReviewFindingsInvalid, guide } };
  const known = { ...guide, example: { code_review: { scope } } };
  const changed = { ...guide, example: { code_review: { scope: other.scope } } };
  const preserve = { isError: true, result: { code: ErrorCode.GitReviewFindingsInvalid, guide: known } };
  expect(t.fake.toolCalls).toMatchObject([
    { isError: false, result: guide },
    { isError: false, result: { ok: true } },
    rejected,
    rejected,
    { isError: true, result: { code: ErrorCode.ValidationFailed, guide } },
    { isError: false, result: guide },
    correction,
    { isError: false, result: { ...guide, lastRejection: { fields: ['code_review.scope'] } } },
    correction,
    preserve,
    { isError: true, result: { code: ErrorCode.ValidationFailed, guide: known } },
    { isError: false, result: known },
    { isError: false, result: { ok: true } },
    { isError: false, result: known },
    { isError: true, result: { code: ErrorCode.GitReviewFindingsInvalid, guide: changed } },
    { isError: false, result: changed },
    { isError: false, result: { ok: true } },
    { isError: false, result: known },
    preserve,
    { isError: false, result: known },
    preserve,
    preserve,
    { isError: false, result: { accepted: true } },
  ]);
  expect((await t.call(getTaskOp, { id: task.id })).body.codeReview).toMatchObject({
    summary,
    report: { scope, findings: [{ ...finding, location: { commit: from, path } }] },
  });

  // 来源分支推进不改变已启动任务的终点。即使复核后没有发现，也必须交回实际范围。
  await repo.git('commit', '--allow-empty', '-m', 'advance main');
  t.fake.enqueue(
    script()
      .callTool('submit_result', { summary: '撤回误报' })
      .callTool('submit_result', { summary: '复核完成', code_review: { scope, findings: [] } }),
  );
  const revised = taskReaches(t, TaskStatus.Review);
  await t.call(requestChangesOp, { id: task.id, reason: 'user', feedback: '核对上游是否已保证优惠额不超限' });
  await revised;
  await t.fake.settled();
  expect(t.fake.toolCalls.at(-2)).toMatchObject(correction);
  expect((await t.call(getTaskOp, { id: task.id })).body.codeReview).toEqual({
    requireDiff: true,
    summary: '复核完成',
    report: { scope, findings: [] },
  });
});

it('版本比对跳过首轮清单核验再返工，旧结论只保留在步骤历史', async () => {
  const { project, repo } = await addProject(t, { files: { 'order.ts': 'const due = Math.max(0, total);\n' } });
  const from = await repo.git('rev-parse', 'HEAD');
  await writeFile(join(repo.path, 'order.ts'), 'const due = total;\n');
  await repo.git('commit', '-am', 'change payment calculation');
  const to = await repo.git('rev-parse', 'HEAD');
  const scope = { kind: 'diff', from, to };
  const { id } = await createTask(t, { projectId: project.id, workflow: VERSION_REVIEW_WORKFLOW_KEY, start: false });
  await t.call(replaceRequirementsOp, {
    id,
    items: [{ title: '复核金额', expected: '核对折扣上限', verification: { kind: 'manual' } }],
  });
  t.fake.enqueue(script().ask({ question: '需要核对折扣吗？', blocking: true }));
  const waiting = nodeReaches(t, TASK_CODE_REVIEW_NODE_KEY, NodeStatus.WaitingInput);
  await t.call(startTaskOp, { id });
  await waiting;
  const task = (await t.call(getTaskOp, { id })).body;
  const check = task.nodes.find((node) => node.kind === NodeKind.Verify);
  const [question] = task.openInbox;
  if (!question || !check) throw new Error('Missing review question or verification step');
  expect((await t.call(skipNodeOp, { id, nodeId: check.id })).body.status).toBe(NodeStatus.Skipped);

  const original = '金额可能为负。';
  const finding = {
    path: 'order.ts',
    line: 1,
    severity: 'major',
    category: 'correctness',
    title: '缺少下限',
    description: original,
  };
  t.fake.enqueue(
    script().callTool('submit_result', { summary: original, code_review: { scope, findings: [finding] } }),
  );
  const first = taskReaches(t, TaskStatus.Review);
  await t.call(resolveInboxOp, { id: question.id, response: { answer: '需要。' } });
  await first;
  expect((await t.call(getTaskOp, { id })).body.result?.summary).toBe(original);

  const corrected = '上游已限制折扣，撤回误报。';
  const verified = '请人工复核折扣上限。';
  t.fake.enqueue(script().callTool('submit_result', { summary: corrected, code_review: { scope, findings: [] } }));
  t.fake.enqueue(script().callTool('submit_result', { summary: verified }));
  const revised = taskReaches(t, TaskStatus.Review);
  await t.call(requestChangesOp, { id, reason: 'user', feedback: '检查上游折扣上限' });
  await revised;
  const { result, codeReview } = (await t.call(getTaskOp, { id })).body;
  expect(codeReview?.summary).toBe(corrected);
  expect(result?.nodeSummaries.map((entry) => entry.summary)).toEqual([original, corrected, verified]);
  expect(result?.summary).toContain(corrected);
  expect(result?.summary).toContain(verified);
  expect(result?.summary).not.toContain(original);
});

it('版本比对升级保留已冻结的文件报告和纯文字修订', async () => {
  const { project, repo } = await addProject(t);
  const config = loadConfig({ AW_DATA_DIR: t.dataDir, AW_API_TOKEN: 'x'.repeat(32) });
  const seed = loadBuiltinWorkflows(config.promptsDir).find((item) => item.key === VERSION_REVIEW_WORKFLOW_KEY);
  if (!seed) throw new Error('Missing version review workflow');
  const { workflows } = t.app.services;
  const { reviewScope: _scope, ...definition } = seed.definition;
  workflows.syncBuiltin([{ ...seed, definition }]);
  const legacy = await createTask(t, { projectId: project.id, workflow: seed.key, start: false });
  workflows.syncBuiltin([seed]);
  expect(workflows.latest(seed.key).id).not.toBe(legacy.workflow.id);
  const scope = { kind: 'files', commit: await repo.git('rev-parse', 'HEAD'), directory: '' };
  t.fake.enqueue(script().callTool('submit_result', { summary: '旧版文件报告', code_review: { scope, findings: [] } }));
  const ready = taskReaches(t, TaskStatus.Review);
  await t.call(startTaskOp, { id: legacy.id });
  await ready;
  expect((await t.call(getTaskOp, { id: legacy.id })).body.codeReview?.report?.scope).toEqual(scope);
  t.fake.enqueue(script().callTool('submit_result', { summary: '旧版文本修订' }));
  const revised = taskReaches(t, TaskStatus.Review);
  await t.call(requestChangesOp, { id: legacy.id, reason: 'user', feedback: '检查是否漏项' });
  await revised;
  expect((await t.call(getTaskOp, { id: legacy.id })).body.codeReview).toEqual({
    summary: '旧版文本修订',
    report: null,
  });
});

it('复制和编辑版本比对模板仍按自定义流程提交', async () => {
  const { project } = await addProject(t);
  const latest = t.app.services.workflows.latest(VERSION_REVIEW_WORKFLOW_KEY);
  const copy = await t.call(createWorkflowOp, { key: 'my_review', name: '我的审查', copyFrom: latest.id });
  expect(copy.status).toBe(201);
  expect(copy.body.definition).not.toHaveProperty('reviewScope');
  const edited = await t.call(updateWorkflowOp, { id: copy.body.id, definition: latest.definition });
  expect(edited.status).toBe(200);
  expect(edited.body.definition).not.toHaveProperty('reviewScope');
  const task = await createTask(t, { projectId: project.id, workflow: edited.body.key, start: false });
  t.fake.enqueue(script().callTool('get_submission_guide', {}).callTool('submit_result', { summary: '自定义报告' }));
  const ready = taskReaches(t, TaskStatus.Review);
  await t.call(startTaskOp, { id: task.id });
  await ready;
  await t.fake.settled();
  expect(t.fake.prompts[0]?.text).toContain('未开放 code_review 时只提交 summary');
  expect(t.fake.toolCalls).toMatchObject([
    { isError: false, result: { required: ['summary'], omit: expect.arrayContaining(['code_review']) } },
    { isError: false, result: { accepted: true } },
  ]);
});
