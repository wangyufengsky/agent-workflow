import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { loadBuiltinWorkflows } from '@aw/builtin';
import {
  acceptNodeOp,
  ComparisonBasisKind,
  ComparisonEvidenceType,
  ComparisonSide,
  ComparisonStep,
  ComparisonVerdict,
  cancelTaskOp,
  confirmPlanOp,
  createTaskOp,
  deleteTaskOp,
  ErrorCode,
  getTaskOp,
  McpToolName,
  NodeStatus,
  OPENCODE_AGENT_NAME,
  RoleBaseAgent,
  requestChangesOp,
  SYSTEM_COMPARE_WORKFLOW_KEY,
  saveDraftPlanOp,
  skipNodeOp,
  startTaskOp,
  TaskStatus,
  TransactionMapping,
  type TransactionRow,
  taskDiffOp,
  updateProjectOp,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp } from '../../../test/helpers/app.ts';
import { addProject, nodeReaches, taskReaches, workflowId } from '../../../test/helpers/tasks.ts';
import { loadConfig } from '../../core/config.ts';
import { comparisonSnapshotPath } from '../worktrees/index.ts';

it('旧侧检出改到另一游离提交时保留历史，切回固定提交后才可读取任务差异', async () => {
  const t = await createTestApp();
  try {
    const current = await addProject(t);
    const legacy = await addProject(t);
    const pinned = await legacy.repo.git('rev-parse', 'HEAD');
    const plan = taskReaches(t, TaskStatus.PlanReview);
    const { body: task } = await t.call(createTaskOp, {
      workflowId: await workflowId(t, SYSTEM_COMPARE_WORKFLOW_KEY),
      projectId: current.project.id,
      comparison: { oldProjectId: legacy.project.id },
      checkpoints: { confirm_plan: true },
      requirement: '比较交易入口',
    });
    await plan;
    const tree = t.app.services.worktrees.findByTask(task.id);
    if (!tree) throw new Error('Missing comparison checkout');
    const old = comparisonSnapshotPath(tree);
    await legacy.repo.git('commit', '--allow-empty', '-m', 'later');
    await legacy.repo.git('-C', old, 'switch', '--detach', 'main');
    expect((await t.call(getTaskOp, { id: task.id })).body.status).toBe(TaskStatus.PlanReview);
    expect((await t.call(taskDiffOp, { id: task.id })).raw.json()).toMatchObject({
      error: { code: ErrorCode.AssistantWorkspaceUnavailable },
    });
    await legacy.repo.git('-C', old, 'switch', '--detach', pinned);
    expect((await t.call(taskDiffOp, { id: task.id })).status).toBe(200);
  } finally {
    await t.close();
  }
});

it('比对失败后取消和删除任务时保留占用老侧路径的同提交用户工作区', async () => {
  const t = await createTestApp();
  try {
    const current = await addProject(t);
    const legacy = await addProject(t);
    const created = await t.call(createTaskOp, {
      workflowId: await workflowId(t, SYSTEM_COMPARE_WORKFLOW_KEY),
      projectId: current.project.id,
      comparison: { oldProjectId: legacy.project.id },
      requirement: '比较交易入口',
      start: false,
    });
    expect(created.status).toBe(201);
    const { id: taskId, key } = created.body;
    const path = join(await realpath(t.dataDir), 'worktrees', current.project.slug, key);
    const oldPath = comparisonSnapshotPath({ path, taskId });
    const commit = (await legacy.repo.git('rev-parse', 'HEAD')).trim();
    await mkdir(dirname(oldPath), { recursive: true });
    await legacy.repo.git('worktree', 'add', '--detach', oldPath, commit);
    const changed = join(oldPath, 'user-notes.txt');
    await writeFile(changed, 'Keep this user file');
    const failed = taskReaches(t, TaskStatus.Failed);
    expect((await t.call(startTaskOp, { id: taskId })).status).toBe(200);
    await failed;
    expect((await t.call(getTaskOp, { id: taskId })).body.failure).toMatchObject({
      code: ErrorCode.WorktreeCreateFailed,
    });
    expect((await t.call(cancelTaskOp, { id: taskId })).status).toBe(200);
    expect((await t.call(deleteTaskOp, { id: taskId })).status).toBe(204);
    expect(await readFile(changed, 'utf8')).toBe('Keep this user file');
    expect(await legacy.repo.git('worktree', 'list', '--porcelain')).toContain(`HEAD ${commit}\ndetached`);
  } finally {
    await t.close();
  }
});

it('交易清单修正并确认子集后，规则和报告收到用户确认的交易标识与文件行号', async () => {
  const t = await createTestApp();
  try {
    const current = await addProject(t);
    const old = await addProject(t);
    await t.call(updateProjectOp, { id: current.project.id, replayCommand: 'must-not-run-without-a-scene' });
    const rows = [
      { oldId: 'OLD', newId: 'NEW', status: TransactionMapping.Mapped, evidence: [oldSource] },
      { oldId: null, newId: 'ADDED', status: TransactionMapping.Added, evidence: [newSource] },
      { oldId: 'RETIRED', newId: null, status: TransactionMapping.Retired, evidence: [oldSource] },
      { oldId: 'UNMATCHED', newId: null, status: TransactionMapping.Unmatched, evidence: [oldSource] },
      { oldId: 'PENDING', newId: null, status: TransactionMapping.Pending, evidence: [oldSource] },
    ] satisfies [TransactionRow, ...TransactionRow[]];
    t.fake.enqueue(
      script()
        .callTool(McpToolName.GetSubmissionGuide)
        .callTool(McpToolName.SubmitResult, {
          summary: '缺少状态',
          comparison: {
            stage: ComparisonStep.Inventory,
            gaps: [],
            rows: [{ oldId: 'OLD', newId: 'NEW', evidence: [oldSource] }],
          },
        })
        .callTool(McpToolName.SubmitResult, {
          summary: '缺少依据',
          comparison: { stage: ComparisonStep.Inventory, gaps: [], rows: [{ ...rows[0], evidence: [] }] },
        })
        .callTool(McpToolName.SubmitResult, {
          summary: '初步清单',
          comparison: { stage: ComparisonStep.Inventory, gaps: ['动态注册入口未完整覆盖'], rows },
        }),
      { title: '交易清单' },
    );
    const rules = [1, 3, 6].map((row) => ({
      row,
      comparison: '对照入口、落库与转发',
      evidence: [oldSource, newSource],
    }));
    t.fake.enqueue(
      script()
        .callTool(McpToolName.GetTaskContext)
        .callTool(McpToolName.GetSubmissionGuide)
        .callTool(McpToolName.SubmitResult, {
          summary: '缺老侧证据',
          comparison: { stage: ComparisonStep.Rules, rows: rules.map((item) => ({ ...item, evidence: [newSource] })) },
        })
        .callTool(McpToolName.SubmitResult, {
          summary: '规则已核对',
          comparison: { stage: ComparisonStep.Rules, rows: rules },
        }),
      { title: '规则对照' },
    );
    const reportRows = [
      {
        row: 1,
        verdict: ComparisonVerdict.Same,
        evidenceType: ComparisonEvidenceType.Static,
        reason: '入口保持一致',
        evidence: [newSource],
      },
      {
        row: 3,
        verdict: ComparisonVerdict.ExpectedChange,
        evidenceType: ComparisonEvidenceType.Static,
        reason: '退役经业务确认',
        expectedBy: { kind: ComparisonBasisKind.Approver, reference: '张三' },
        evidence: [oldSource],
      },
      {
        row: 6,
        verdict: ComparisonVerdict.InsufficientEvidence,
        evidenceType: ComparisonEvidenceType.Static,
        reason: '拆分出的交易暂无历史记录',
        evidence: [oldSource, newSource],
      },
    ];
    t.fake.enqueue(
      script()
        .callTool(McpToolName.GetTaskContext)
        .callTool(McpToolName.GetSubmissionGuide)
        .callTool(McpToolName.SubmitResult, {
          summary: '缺协议条款或确认人',
          comparison: {
            stage: ComparisonStep.Report,
            rows: reportRows.map(({ expectedBy: _expectedBy, ...item }) => item),
          },
        })
        .callTool(McpToolName.SubmitResult, {
          summary: '比对完成',
          comparison: { stage: ComparisonStep.Report, rows: reportRows },
        }),
      { title: '比对报告' },
    );
    const reviewNeeded = nodeReaches(t, ComparisonStep.Inventory, NodeStatus.AwaitingAcceptance);
    const created = await t.call(createTaskOp, {
      workflowId: await workflowId(t, SYSTEM_COMPARE_WORKFLOW_KEY),
      projectId: current.project.id,
      comparison: { oldProjectId: old.project.id },
      requirement: '比对交易',
    });
    expect(created.status).toBe(201);
    const { id } = created.body;
    const { node } = await reviewNeeded;
    await t.fake.settled();
    expect(t.fake.sessions.map(({ title }) => title)).toEqual([expect.stringContaining('交易清单')]);
    expect(
      t.fake.toolCalls.filter(({ name }) => name === McpToolName.SubmitResult).map(({ result }) => result),
    ).toEqual([
      expect.objectContaining({
        code: ErrorCode.ValidationFailed,
        details: {
          issues: expect.arrayContaining([expect.objectContaining({ path: ['comparison', 'rows', 0, 'status'] })]),
        },
      }),
      expect.objectContaining({
        code: ErrorCode.ValidationFailed,
        details: {
          issues: expect.arrayContaining([expect.objectContaining({ path: ['comparison', 'rows', 0, 'evidence'] })]),
        },
      }),
      expect.objectContaining({ accepted: true }),
    ]);
    const before = (await t.call(getTaskOp, { id })).body;
    expect(before.comparisonReview?.rows.map(({ status }) => status)).toEqual(Object.values(TransactionMapping));
    const [first, ...others] = rows;
    const confirmedRows = [
      { ...first, newId: 'NEW-EDITED', evidence: [{ ...newSource, line: 2 }] },
      ...others,
      { ...first, newId: 'NEW-SPLIT', evidence: [oldSource, { ...newSource, line: 3 }] },
    ];
    const finished = taskReaches(t, TaskStatus.Review);
    expect(
      (
        await t.call(acceptNodeOp, {
          id,
          nodeId: node.id,
          comparison: { rows: confirmedRows, selectedRows: [1, 3, 6], submittedAttempt: node.attemptCount },
        })
      ).status,
    ).toBe(200);
    await finished;
    await t.fake.settled();
    const approved = [1, 3, 6].map((row) => ({ ...confirmedRows[row - 1], row }));
    expect(
      t.fake.toolCalls
        .filter(({ name, isError }) => name === McpToolName.SubmitResult && isError)
        .slice(2)
        .map(({ result }) => result),
    ).toMatchObject([
      {
        code: ErrorCode.ValidationFailed,
        details: { issues: [expect.objectContaining({ message: expect.stringContaining('old and new') })] },
      },
      {
        code: ErrorCode.ValidationFailed,
        details: { issues: [expect.objectContaining({ path: ['comparison', 'rows', 1, 'expectedBy'] })] },
      },
    ]);
    const contexts = t.fake.toolCalls
      .filter(({ name }) => name === McpToolName.GetTaskContext)
      .map(({ result }) => result);
    expect(contexts).toMatchObject([
      { comparisonInput: { totalRows: 6, transactions: approved } },
      { comparisonInput: { totalRows: 6, transactions: approved, rules } },
    ]);
    const detail = (await t.call(getTaskOp, { id })).body;
    expect(detail.nodes.map(({ key }) => key)).toEqual(Object.values(ComparisonStep));
    expect(detail.comparisonReplayReport).toBeUndefined();
    expect(detail.comparisonReport).toMatchObject({
      totalRows: 6,
      gaps: ['动态注册入口未完整覆盖'],
      rows: reportRows.map((row, i) => ({ ...row, transaction: confirmedRows[row.row - 1], rule: rules[i] })),
    });
    const revisedRows = reportRows.map((row) => ({ ...row, reason: `复核后补充：${row.reason}` }));
    t.fake.enqueue(
      script()
        .callTool(McpToolName.GetTaskContext, {})
        .callTool(McpToolName.GetNodeOutput, { node_key: ComparisonStep.Report })
        .callTool(McpToolName.SubmitResult, { summary: '缺少比对结果' })
        .callTool(McpToolName.GetSubmissionGuide)
        .callTool(McpToolName.SubmitResult, {
          summary: '更新判定说明',
          comparison: { stage: ComparisonStep.Report, rows: revisedRows },
        }),
      { title: '按反馈修改' },
    );
    const revised = taskReaches(t, TaskStatus.Review);
    expect((await t.call(requestChangesOp, { id, reason: 'user', feedback: '请补充判定说明' })).status).toBe(200);
    await revised;
    expect(t.fake.toolCalls.find(({ name }) => name === McpToolName.GetNodeOutput)?.result).toMatchObject({
      comparison: { stage: ComparisonStep.Report, rows: reportRows },
    });
    const revisedDetail = (await t.call(getTaskOp, { id })).body;
    expect(revisedDetail.result?.summary).toBe('更新判定说明');
    expect(revisedDetail.comparisonReport).toMatchObject({
      totalRows: 6,
      gaps: ['动态注册入口未完整覆盖'],
      rows: revisedRows.map((row, i) => ({ ...row, transaction: confirmedRows[row.row - 1], rule: rules[i] })),
    });
    expect(t.fake.toolCalls.filter(({ name }) => name === McpToolName.GetTaskContext).at(-1)?.result).toMatchObject({
      comparisonInput: { totalRows: 6, transactions: approved, rules },
      submission: { tool: McpToolName.SubmitResult, allowed: expect.arrayContaining(['comparison']) },
    });
    const required = ['summary', 'comparison'];
    expect(
      t.fake.toolCalls.findLast(({ name, isError }) => name === McpToolName.SubmitResult && isError)?.result,
    ).toMatchObject({
      code: ErrorCode.ValidationFailed,
      details: { issues: [{ path: ['comparison', 'stage'] }] },
      guide: { required },
    });
    const guides = t.fake.toolCalls
      .filter(({ name }) => name === McpToolName.GetSubmissionGuide)
      .map(({ result }) => result);
    expect(guides).toMatchObject(
      [ComparisonStep.Inventory, ComparisonStep.Rules, ComparisonStep.Report, ComparisonStep.Report].map((stage) => ({
        required,
        example: { comparison: { stage } },
      })),
    );
    const reportSession = t.fake.sessions.find(({ title }) => title.includes('比对报告'));
    expect(reportSession).toMatchObject({
      agent: OPENCODE_AGENT_NAME[RoleBaseAgent.Reviewer],
      permission: expect.arrayContaining([
        expect.objectContaining({ permission: 'edit', action: 'deny', pattern: expect.stringMatching(/-old[/\\]\*$/) }),
        { permission: 'bash', action: 'deny', pattern: '*' },
      ]),
    });
  } finally {
    await t.close();
  }
});

const oldSource = { side: ComparisonSide.Old, path: 'README.md', line: 1 };
const newSource = { side: ComparisonSide.New, path: 'README.md', line: 1 };

it('已固定到 B1 单节点定义的比对任务继续接受文本结果', async () => {
  const t = await createTestApp();
  try {
    const current = await addProject(t);
    const old = await addProject(t);
    const seeds = loadBuiltinWorkflows(loadConfig({ AW_DATA_DIR: t.dataDir, AW_API_TOKEN: 'x'.repeat(32) }).promptsDir);
    t.app.services.workflows.syncBuiltin(
      seeds.map((seed) =>
        seed.key !== SYSTEM_COMPARE_WORKFLOW_KEY
          ? seed
          : {
              ...seed,
              definition: {
                ...seed.definition,
                template: {
                  nodes: [
                    {
                      key: ComparisonStep.Inventory,
                      title: '交易清单',
                      roleKey: 'reviewer',
                      instructions: '提交文本报告',
                      dependsOn: [],
                      acceptance: { checks: [], manual: false },
                    },
                  ],
                },
              },
            },
      ),
    );
    const legacy = await t.call(createTaskOp, {
      workflowId: await workflowId(t, SYSTEM_COMPARE_WORKFLOW_KEY),
      projectId: current.project.id,
      comparison: { oldProjectId: old.project.id },
      requirement: '旧比对任务',
      start: false,
    });
    expect(legacy.status).toBe(201);
    t.app.services.workflows.syncBuiltin(seeds);
    t.fake.enqueue(
      script().callTool(McpToolName.GetSubmissionGuide).callTool(McpToolName.SubmitResult, { summary: '原文本结论' }),
      { title: '交易清单' },
    );
    const done = taskReaches(t, TaskStatus.Review);
    await t.call(startTaskOp, { id: legacy.body.id });
    await done;
    const detail = (await t.call(getTaskOp, { id: legacy.body.id })).body;
    expect(detail.result?.summary).toBe('原文本结论');
    expect(detail.comparison?.structured).toBeUndefined();
    expect(detail.comparisonReport).toBeUndefined();
    expect(detail.nodes.map(({ key }) => key)).toEqual([ComparisonStep.Inventory]);

    t.fake.enqueue(
      script()
        .callTool(McpToolName.GetSubmissionGuide)
        .callTool(McpToolName.SubmitResult, { summary: '修订后的原文本结论' }),
      {
        title: '按反馈修改',
      },
    );
    const revised = taskReaches(t, TaskStatus.Review);
    expect(
      (await t.call(requestChangesOp, { id: legacy.body.id, reason: 'user', feedback: '请校对原结论' })).status,
    ).toBe(200);
    await revised;
    const revisedDetail = (await t.call(getTaskOp, { id: legacy.body.id })).body;
    expect(revisedDetail.result?.summary).toBe('修订后的原文本结论');
    expect(revisedDetail.comparisonReport).toBeUndefined();
    const textOnly = { required: ['summary'], omit: expect.arrayContaining(['comparison']) };
    expect(
      t.fake.toolCalls.filter(({ name }) => name === McpToolName.GetSubmissionGuide).map(({ result }) => result),
    ).toMatchObject([textOnly, textOnly]);
  } finally {
    await t.close();
  }
});

it('结构化比对的三步不能跳过或通过计划编辑移除，确认后按原依赖交付报告', async () => {
  const t = await createTestApp();
  try {
    const current = await addProject(t);
    const old = await addProject(t);
    const evidence = [oldSource, newSource];
    const inventory = { oldId: 'OLD', newId: 'NEW', status: TransactionMapping.Mapped, evidence };
    t.fake.enqueue(
      script().callTool(McpToolName.SubmitResult, {
        summary: '交易清单',
        comparison: { stage: ComparisonStep.Inventory, rows: [inventory], gaps: [] },
      }),
      { title: '交易清单' },
    );
    t.fake.enqueue(
      script().callTool(McpToolName.SubmitResult, {
        summary: '完成规则对照',
        comparison: { stage: ComparisonStep.Rules, rows: [{ row: 1, comparison: '保持一致', evidence }] },
      }),
      { title: '规则对照' },
    );
    t.fake.enqueue(
      script().callTool(McpToolName.SubmitResult, {
        summary: '完成报告',
        comparison: {
          stage: ComparisonStep.Report,
          rows: [
            {
              row: 1,
              verdict: ComparisonVerdict.Same,
              evidenceType: ComparisonEvidenceType.Static,
              reason: '保持一致',
              evidence,
            },
          ],
        },
      }),
      { title: '比对报告' },
    );
    const planReview = taskReaches(t, TaskStatus.PlanReview);
    const started = await t.call(createTaskOp, {
      workflowId: await workflowId(t, SYSTEM_COMPARE_WORKFLOW_KEY),
      projectId: current.project.id,
      comparison: { oldProjectId: old.project.id },
      checkpoints: { confirm_plan: true },
      requirement: '比对一笔退款交易',
    });
    expect(started.status).toBe(201);
    const { id } = started.body;
    await planReview;
    const { plan } = (await t.call(getTaskOp, { id })).body;
    if (plan === null) throw new Error('Missing comparison plan');
    const edit = await t.call(saveDraftPlanOp, {
      id,
      baseVersion: plan.version,
      graph: {
        nodes: plan.graph.nodes
          .filter(({ key }) => key !== ComparisonStep.Rules)
          .map((node) => ({
            ...node,
            dependsOn: node.dependsOn.filter((key) => key !== ComparisonStep.Rules),
          })),
      },
    });
    expect(edit.status).toBe(409);
    expect(edit.body).toMatchObject({ error: { code: ErrorCode.NodeNotEditable } });
    const bypassRules = await t.call(saveDraftPlanOp, {
      id,
      baseVersion: plan.version,
      graph: {
        nodes: plan.graph.nodes.map((step) =>
          step.key === ComparisonStep.Report ? { ...step, dependsOn: [ComparisonStep.Inventory] } : step,
        ),
      },
    });
    expect(bypassRules.status).toBe(409);
    expect(bypassRules.body).toMatchObject({ error: { code: ErrorCode.NodeNotEditable } });

    const inventoryReady = nodeReaches(t, ComparisonStep.Inventory, NodeStatus.AwaitingAcceptance);
    expect((await t.call(confirmPlanOp, { id, version: plan.version })).status).toBe(200);
    const { node } = await inventoryReady;
    const waiting = (await t.call(getTaskOp, { id })).body;
    for (const { id: nodeId } of waiting.nodes) {
      const skipped = await t.call(skipNodeOp, { id, nodeId });
      expect(skipped.status).toBe(409);
      expect(skipped.body).toMatchObject({ error: { code: ErrorCode.NodeNotEditable } });
    }
    const reportReady = taskReaches(t, TaskStatus.Review);
    expect((await t.call(acceptNodeOp, { id, nodeId: node.id })).status).toBe(200);
    await reportReady;
    const result = await t.call(getTaskOp, { id });
    expect(result.status).toBe(200);
    expect(result.body.comparisonReport?.rows).toMatchObject([
      { transaction: inventory, rule: { comparison: '保持一致', evidence } },
    ]);
  } finally {
    await t.close();
  }
});
