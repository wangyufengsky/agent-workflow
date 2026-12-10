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
  startTaskOp,
  TaskStatus,
  TransactionMapping,
  type TransactionRow,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp } from '../../../test/helpers/app.ts';
import { addProject, nodeReaches, taskReaches, workflowId } from '../../../test/helpers/tasks.ts';
import { loadConfig } from '../../core/config.ts';
import { comparisonSnapshotPath } from '../worktrees/index.ts';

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
    const rows = [
      { oldId: 'OLD', newId: 'NEW', status: TransactionMapping.Mapped, evidence: [oldSource] },
      { oldId: null, newId: 'ADDED', status: TransactionMapping.Added, evidence: [newSource] },
      { oldId: 'RETIRED', newId: null, status: TransactionMapping.Retired, evidence: [oldSource] },
      { oldId: 'UNMATCHED', newId: null, status: TransactionMapping.Unmatched, evidence: [oldSource] },
      { oldId: 'PENDING', newId: null, status: TransactionMapping.Pending, evidence: [oldSource] },
    ] satisfies [TransactionRow, ...TransactionRow[]];
    t.fake.enqueue(
      script()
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
    });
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
    t.fake.enqueue(script().callTool(McpToolName.SubmitResult, { summary: '原文本结论' }), { title: '交易清单' });
    const done = taskReaches(t, TaskStatus.Review);
    await t.call(startTaskOp, { id: legacy.body.id });
    await done;
    const detail = (await t.call(getTaskOp, { id: legacy.body.id })).body;
    expect(detail.result?.summary).toBe('原文本结论');
    expect(detail.comparisonReport).toBeUndefined();
    expect(detail.nodes.map(({ key }) => key)).toEqual([ComparisonStep.Inventory]);

    t.fake.enqueue(script().callTool(McpToolName.SubmitResult, { summary: '修订后的原文本结论' }), {
      title: '按反馈修改',
    });
    const revised = taskReaches(t, TaskStatus.Review);
    expect(
      (await t.call(requestChangesOp, { id: legacy.body.id, reason: 'user', feedback: '请校对原结论' })).status,
    ).toBe(200);
    await revised;
    const revisedDetail = (await t.call(getTaskOp, { id: legacy.body.id })).body;
    expect(revisedDetail.result?.summary).toBe('修订后的原文本结论');
    expect(revisedDetail.comparisonReport).toBeUndefined();
  } finally {
    await t.close();
  }
});
