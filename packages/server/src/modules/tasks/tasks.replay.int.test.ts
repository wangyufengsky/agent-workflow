import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import {
  AttemptStatus,
  acceptNodeOp,
  COMPARISON_REPLAY_STEP,
  ComparisonBasisKind,
  ComparisonEvidenceType,
  ComparisonSide,
  ComparisonStep,
  ComparisonVerdict,
  cancelTaskOp,
  comparisonReplayDispositionOp,
  comparisonReplayRepairOp,
  comparisonReplayRetestOp,
  createTaskOp,
  FUNCTIONAL_TEST_NODE,
  FUNCTIONAL_TEST_WORKFLOW_KEY,
  functionalTestApproveRevisionOp,
  functionalTestReadOp,
  functionalTestSnapshotSchema,
  getTaskOp,
  MCP_SESSION_ARG,
  McpToolName,
  NodeStatus,
  ReplayDisposition,
  type ReplayScenario,
  replayScenarioKey,
  requestChangesOp,
  ServerEventType,
  SYSTEM_COMPARE_WORKFLOW_KEY,
  startTaskOp,
  TaskStatus,
  TransactionMapping,
  updateProjectOp,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { callTool, connectMcp } from '../../../test/helpers/mcp.ts';
import { addProject, nodeReaches, taskReaches, workflowId } from '../../../test/helpers/tasks.ts';

it('同一个新侧脚本回放两侧，保留差异处置，并以原场景版本只复测修复提交', async () => {
  const app = await createTestApp();
  const endpoint = createServer((_, response) => response.end('ok'));
  await new Promise<void>((resolve) => endpoint.listen(0, '127.0.0.1', resolve));
  const client = await connectMcp(app.mcpUrl, app.app.mcpToken);
  try {
    const address = endpoint.address();
    if (address === null || typeof address === 'string') throw new Error('Test endpoint did not bind');
    const fixture = await readFile(
      new URL('../../../../../e2e/fixtures/comparison-replay.mjs', import.meta.url),
      'utf8',
    );
    const current = await addProject(app, { files: { 'replay.mjs': fixture }, checkCommand: null });
    const legacy = await addProject(app, { checkCommand: null });
    const commands = await app.call(updateProjectOp, { id: current.project.id, replayCommand: 'node replay.mjs' });
    expect(commands.body.replayCommand).toBe('node replay.mjs');

    const source = (
      await app.call(createTaskOp, {
        projectId: current.project.id,
        workflowId: await workflowId(app, FUNCTIONAL_TEST_WORKFLOW_KEY),
        requirement: '保存场景',
        functionalTest: { target: `http://127.0.0.1:${address.port}`, writes: [], caseAttachmentIds: [] },
        start: false,
      })
    ).body;
    function phase(key: string) {
      const active = waitForEvent(
        app.app.events,
        ServerEventType.AttemptUpdated,
        ({ attempt, nodeId, taskId }) =>
          taskId === source.id &&
          attempt.status === AttemptStatus.Running &&
          app.app.services.tasks.detail(taskId).nodes.some((node) => node.id === nodeId && node.key === key),
      );
      app.fake.enqueue(script().hang());
      return active;
    }
    async function tool(active: ReturnType<typeof phase>, name: McpToolName, args: Record<string, unknown> = {}) {
      const { attempt } = await active;
      const result = await callTool(client, name, {
        ...args,
        [MCP_SESSION_ARG]: app.app.services.attempts.get(attempt.id).opencodeSessionId,
      });
      expect(result.isError, JSON.stringify(result.body)).toBe(false);
      return result.body;
    }
    const kinds = ['ignore', 'response', 'duplicate', 'failed'] as const;
    const scenario = (mode: string): ReplayScenario => ({
      input: { mode },
      old: { target: 'old-test', parameters: 'old' },
      new: { target: 'new-test', parameters: 'new' },
      ignore: [
        { path: '/response/serial', reason: '两侧生成不同流水号' },
        { path: '/downstreamCalls/0/trace', reason: '运行时跟踪标识' },
      ],
      tolerances: [{ path: '/response/amount', maxDelta: 1, reason: '测试金额舍入' }],
    });
    const definition = (mode: string) => ({
      title: mode,
      requirement: '验证退款明细',
      steps: [
        {
          kind: 'http',
          title: '读取探针',
          method: 'GET',
          path: '/',
          assertions: [{ field: 'status', equals: 200, basis: '夹具约定' }],
        },
      ],
      replayScenario: scenario(mode),
    });
    const author = phase(FUNCTIONAL_TEST_NODE.Author);
    expect((await app.call(startTaskOp, { id: source.id })).status).toBe(200);
    // 版本 1 通过真实功能测试的保存工具产生。
    for (const mode of [...kinds, 'omitted']) await tool(author, McpToolName.TestCaseSave, definition(mode));
    await tool(author, McpToolName.TestCaseSave, { ...definition('failed'), title: 'failed-mixed' });
    const saved = functionalTestSnapshotSchema.parse(
      (await app.call(functionalTestReadOp, { taskId: source.id })).body,
    ).cases;
    const duplicate = saved.find(({ title }) => title === 'duplicate');
    const omitted = saved.find(({ title }) => title === 'omitted');
    if (duplicate === undefined || omitted === undefined) throw new Error('Missing replay scenario');
    const environment = phase(FUNCTIONAL_TEST_NODE.Environment);
    await tool(author, McpToolName.SubmitResult, { summary: '已保存回放场景' });
    const { id: runId } = await tool(environment, McpToolName.TestEnvironmentPrepare);
    const execute = phase(FUNCTIONAL_TEST_NODE.Execute);
    await tool(environment, McpToolName.SubmitResult, { summary: '环境就绪' });
    await tool(execute, McpToolName.TestCaseRun, {
      runId,
      caseId: duplicate.id,
      version: 1,
      executionId: 'duplicate-v1',
    });
    const { proposal } = await tool(execute, McpToolName.TestCaseRevise, {
      caseId: duplicate.id,
      executionId: 'duplicate-v1',
      version: 1,
      reason: '改用另一个回放输入',
      basis: '复测必须固定原版本',
      definition: { ...definition('response'), title: 'duplicate' },
    });
    expect(
      (await app.call(functionalTestApproveRevisionOp, { taskId: source.id, proposal: Number(proposal) })).body.version,
    ).toBe(2);
    await app.call(getTaskOp, { id: source.id });

    const citations = [
      { side: ComparisonSide.Old, path: 'README.md', line: 1 },
      { side: ComparisonSide.New, path: 'replay.mjs', line: 1 },
    ];
    const inventory = kinds.map((mode) => ({
      oldId: `OLD-${mode}`,
      newId: `NEW-${mode}`,
      status: TransactionMapping.Mapped,
      evidence: citations,
    }));
    const rules = [1, 2, 3, 4, 5].map((row) => ({ row, comparison: '核对静态行为', evidence: citations }));
    const enqueueReport = (rows: number[], insufficient = false, title = '比对报告', submitInvalid = insufficient) => {
      const turn = script().callTool(McpToolName.GetTaskContext);
      const outputs = rows.map((row) => ({
        row,
        verdict:
          !insufficient || row === 5
            ? ComparisonVerdict.Same
            : row === 2
              ? ComparisonVerdict.ExpectedChange
              : row === 3
                ? ComparisonVerdict.SuspectedRegression
                : ComparisonVerdict.InsufficientEvidence,
        ...(insufficient && row === 2
          ? { expectedBy: { kind: ComparisonBasisKind.Clause, reference: '测试协议 §2 允许退款手续费调整' } }
          : {}),
        evidenceType: insufficient && row >= 4 ? ComparisonEvidenceType.Static : ComparisonEvidenceType.Replayed,
        reason: '按回放证据交付',
        evidence: citations,
      }));
      if (submitInvalid)
        turn.callTool(McpToolName.SubmitResult, {
          summary: '试图把失败的回放算作实测',
          comparison: {
            stage: ComparisonStep.Report,
            rows: outputs.map((row) => ({ ...row, evidenceType: ComparisonEvidenceType.Replayed })),
          },
        });
      if (submitInvalid)
        turn.callTool(McpToolName.SubmitResult, {
          summary: '试图把尚有差异的两笔交易算作实测一致',
          comparison: {
            stage: ComparisonStep.Report,
            rows: outputs.map(({ expectedBy, ...row }) =>
              row.row === 2 || row.row === 3
                ? { ...row, verdict: ComparisonVerdict.Same }
                : { ...row, ...(expectedBy === undefined ? {} : { expectedBy }) },
            ),
          },
        });
      if (submitInvalid)
        turn.callTool(McpToolName.SubmitResult, {
          summary: '试图把一笔只完成部分场景的交易算作实测一致',
          comparison: {
            stage: ComparisonStep.Report,
            rows: outputs.map((row) => (row.row === 1 ? { ...row, verdict: ComparisonVerdict.Same } : row)),
          },
        });
      app.fake.enqueue(
        turn.callTool(McpToolName.SubmitResult, {
          summary: '报告完成',
          comparison: { stage: ComparisonStep.Report, rows: outputs },
        }),
        { title },
      );
    };
    // 挂起来源功能任务就不再消耗后续比对计划的假模型脚本。
    await app.call(cancelTaskOp, { id: source.id });
    app.fake.enqueue(
      script().callTool(McpToolName.SubmitResult, {
        summary: '交易清单完成',
        comparison: { stage: ComparisonStep.Inventory, rows: inventory, gaps: [] },
      }),
      { title: '交易清单' },
    );
    app.fake.enqueue(
      script().callTool(McpToolName.SubmitResult, {
        summary: '规则完成',
        comparison: { stage: ComparisonStep.Rules, rows: rules },
      }),
      { title: '规则对照' },
    );
    enqueueReport([1, 2, 3, 4, 5], true);
    const awaiting = nodeReaches(app, ComparisonStep.Inventory, NodeStatus.AwaitingAcceptance);
    const compare = await app.call(createTaskOp, {
      projectId: current.project.id,
      workflowId: await workflowId(app, SYSTEM_COMPARE_WORKFLOW_KEY),
      requirement: '回放四类退款场景',
      comparison: {
        oldProjectId: legacy.project.id,
        replay: saved.map(({ id: caseId, title }) => ({
          taskId: source.id,
          caseId,
          version: 1,
          oldId: title === 'duplicate' ? null : `OLD-${title === 'failed-mixed' ? 'ignore' : title}`,
          newId: `NEW-${title === 'failed-mixed' ? 'ignore' : title}`,
        })),
      },
    });
    expect(compare.status).toBe(201);
    const pending = (await awaiting).node;
    const accept = { id: compare.body.id, nodeId: pending.id };
    const omit = { sceneId: replayScenarioKey({ taskId: source.id, caseId: omitted.id, version: 1 }), row: null };
    const inventoryEdit = {
      submittedAttempt: pending.attemptCount,
      selectedRows: [1, 2, 3, 4],
      replayBindings: [omit],
    };
    const missing = await app.call(acceptNodeOp, {
      ...accept,
      comparison: {
        ...inventoryEdit,
        rows: inventory.map((row) => (row.newId === 'NEW-duplicate' ? { ...row, newId: 'EDITED' } : row)),
      },
    });
    expect(missing.status).toBe(400);
    const split = [
      ...inventory,
      { oldId: 'OTHER-OLD', newId: 'NEW-duplicate', status: TransactionMapping.Mapped, evidence: citations },
    ];
    expect(
      (
        await app.call(acceptNodeOp, {
          ...accept,
          comparison: { ...inventoryEdit, selectedRows: [1, 2, 3, 4, 5], rows: split },
        })
      ).status,
    ).toBe(400);
    const firstReport = taskReaches(app, TaskStatus.Review);
    expect(
      (
        await app.call(acceptNodeOp, {
          ...accept,
          comparison: {
            ...inventoryEdit,
            rows: split,
            selectedRows: [1, 2, 3, 4, 5],
            replayBindings: [
              omit,
              { sceneId: replayScenarioKey({ taskId: source.id, caseId: duplicate.id, version: 1 }), row: 3 },
            ],
          },
        })
      ).status,
    ).toBe(200);
    await firstReport;
    let report = (await app.call(getTaskOp, { id: compare.body.id })).body;
    expect(
      app.fake.toolCalls.filter(({ name, isError }) => name === McpToolName.SubmitResult && isError),
    ).toMatchObject([
      {
        result: {
          code: 'VALIDATION_FAILED',
          details: { issues: [{ message: expect.stringContaining('completed replay on both sides') }] },
        },
      },
      {
        result: {
          code: 'VALIDATION_FAILED',
          details: { issues: [{ message: expect.stringContaining('has replay differences') }] },
        },
      },
      {
        result: {
          code: 'VALIDATION_FAILED',
          details: { issues: [{ message: expect.stringContaining('has incomplete replay scenarios') }] },
        },
      },
    ]);
    expect(report.nodes.map(({ key }) => key)).toEqual([
      ComparisonStep.Inventory,
      ComparisonStep.Rules,
      COMPARISON_REPLAY_STEP,
      ComparisonStep.Report,
    ]);
    expect(report.comparisonReport?.rows.map(({ verdict, evidenceType }) => [verdict, evidenceType])).toEqual([
      [ComparisonVerdict.InsufficientEvidence, ComparisonEvidenceType.Replayed],
      [ComparisonVerdict.ExpectedChange, ComparisonEvidenceType.Replayed],
      [ComparisonVerdict.SuspectedRegression, ComparisonEvidenceType.Replayed],
      [ComparisonVerdict.InsufficientEvidence, ComparisonEvidenceType.Static],
      [ComparisonVerdict.Same, ComparisonEvidenceType.Static],
    ]);
    let replay = report.comparisonReplayReport;
    if (replay === undefined) throw new Error('Missing replay report');
    expect(replay.evidence).toMatchObject([
      {
        title: 'ignore',
        differences: [],
        old: { output: { build: 'old-build' } },
        new: { output: { build: 'new-build' } },
      },
      { title: 'response', differences: [{ path: '/response/amount', old: 10, new: 15 }] },
      { title: 'duplicate', differences: [{ path: '/downstreamCalls/1', new: { service: 'ledger' } }] },
      {
        title: 'failed',
        differences: [],
        old: { error: expect.stringContaining('7') },
        new: { output: { build: 'new-build' } },
      },
      { title: 'failed-mixed', row: 1, differences: [], old: { error: expect.stringContaining('7') } },
    ]);
    const repeated = replay.evidence.find(({ title }) => title === 'duplicate');
    if (repeated === undefined) throw new Error('Missing duplicate downstream calls');
    expect(repeated.differences[0]).not.toHaveProperty('old');
    expect(repeated).toMatchObject({
      old: { output: { downstreamCalls: [{ trace: 'old' }] } },
      new: { output: { downstreamCalls: [{ trace: 'new' }, { trace: 'duplicate' }] } },
    });
    const selection = [{ sceneId: repeated.id, path: '/downstreamCalls/1' }];
    expect(
      (
        await app.call(comparisonReplayDispositionOp, {
          taskId: report.id,
          nodeId: replay.nodeId,
          disposition: {
            sceneId: repeated.id,
            path: '/downstreamCalls/1',
            decision: ReplayDisposition.Fix,
            reason: '防止重复入账',
          },
        })
      ).status,
    ).toBe(200);
    expect((await app.call(getTaskOp, { id: report.id })).body.comparisonReplayReport?.dispositions).toMatchObject([
      { reason: '防止重复入账' },
    ]);
    enqueueReport([1, 2, 3, 4, 5], true, '按反馈修改', false);
    const revised = waitForEvent(
      app.app.events,
      ServerEventType.TaskUpdated,
      (task) => task.id === compare.body.id && task.status === TaskStatus.Review,
    );
    expect((await app.call(requestChangesOp, { id: report.id, reason: 'user', feedback: '补充规则说明' })).status).toBe(
      200,
    );
    await revised;
    report = (await app.call(getTaskOp, { id: compare.body.id })).body;
    replay = report.comparisonReplayReport;
    if (replay === undefined) throw new Error('Missing revised replay report');
    expect(replay.dispositions).toMatchObject([{ reason: '防止重复入账' }]);
    expect(report.nodes.find(({ key }) => key === COMPARISON_REPLAY_STEP)?.attemptCount).toBe(1);
    app.fake.enqueue(script().hang(), { title: '定位根因' });
    const repair = await app.call(comparisonReplayRepairOp, { taskId: report.id, nodeId: replay.nodeId, selection });
    expect(repair.status).toBe(200);
    const bugfix = (await app.call(getTaskOp, { id: repair.body.taskId })).body;
    expect(bugfix).toMatchObject({ project: { id: current.project.id }, workflow: { key: 'bugfix' } });
    expect(bugfix.requirement).toContain('/downstreamCalls/1');

    await writeFile(join(current.repo.path, 'repaired.txt'), 'fixed\n');
    await current.repo.git('add', 'repaired.txt');
    await current.repo.git('commit', '-m', 'Stop forwarding twice');
    const fixedCommit = (await current.repo.git('rev-parse', 'HEAD')).trim();
    await legacy.repo.git('commit', '--allow-empty', '-m', 'Old default branch moved');
    const legacyHead = (await legacy.repo.git('rev-parse', 'HEAD')).trim();
    expect(legacyHead).not.toBe(report.comparison?.oldCommit);
    await app.call(updateProjectOp, { id: current.project.id, replayCommand: null });
    enqueueReport([3]);
    const retested = waitForEvent(
      app.app.events,
      ServerEventType.TaskUpdated,
      (task) =>
        task.id !== report.id && task.workflow.key === SYSTEM_COMPARE_WORKFLOW_KEY && task.status === TaskStatus.Review,
    );
    const retest = await app.call(comparisonReplayRetestOp, {
      taskId: report.id,
      nodeId: replay.nodeId,
      selection,
      ref: fixedCommit,
    });
    expect(retest.status).toBe(200);
    expect((await retested).id).toBe(retest.body.taskId);
    const next = (await app.call(getTaskOp, { id: retest.body.taskId })).body;
    expect(next).toMatchObject({
      git: { baseCommit: fixedCommit },
      comparison: { oldCommit: report.comparison?.oldCommit },
      comparisonSourceReport: { taskId: report.id, nodeId: replay.nodeId, staticCommit: report.git.baseCommit },
      comparisonReplayReport: {
        evidence: [{ caseId: duplicate.id, version: 1, row: 3, differences: [], scenario: scenario('duplicate') }],
      },
    });
    expect(next.nodes.map(({ key }) => key)).toEqual([COMPARISON_REPLAY_STEP, ComparisonStep.Report]);
    expect(next.comparisonReport?.rows).toHaveLength(1);
    expect(next.comparisonReplayReport?.dispositions).toEqual([]);
    expect((await current.repo.git('status', '--porcelain')).trim()).toBe('');
    expect((await legacy.repo.git('status', '--porcelain')).trim()).toBe('');
  } finally {
    await client.close();
    await app.close();
    await new Promise<void>((resolve) => endpoint.close(() => resolve()));
  }
}, 45_000);
