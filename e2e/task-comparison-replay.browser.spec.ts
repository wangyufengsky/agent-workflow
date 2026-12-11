import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ComparisonEvidenceType,
  ComparisonSide,
  ComparisonStep,
  ComparisonVerdict,
  FUNCTIONAL_TEST_WORKFLOW_KEY,
  McpToolName,
  TaskStatus,
  ThemeId,
  TransactionMapping,
} from '@aw/shared';
import { expect, test } from '@playwright/test';
import { API_BASE, AUTH } from './env.ts';
import {
  appTool,
  createProject,
  git,
  newConversation,
  patchSettings,
  queueAssistantTurn,
  queueTurn,
  TASK_RUN_TIMEOUT_MS,
} from './helpers.ts';

test.afterEach(({ request }) => patchSettings(request, { 'ui.theme': ThemeId.Codex, 'ui.mode': 'simple' }));

test('项目配置一个回放脚本，按用例版本比对、处置差异并从修复提交复测', async ({ page, request }, info) => {
  await page.setViewportSize({ width: 1280, height: 1060 });
  await patchSettings(request, { 'ui.theme': ThemeId.Codex, 'ui.mode': 'simple' });
  const current = await createProject(request, null);
  const legacy = await createProject(request, null);
  writeFileSync(
    join(current.repoPath, 'replay.mjs'),
    readFileSync(new URL('./fixtures/comparison-replay.mjs', import.meta.url)),
  );
  git(current.repoPath, 'add', 'replay.mjs');
  git(current.repoPath, 'commit', '-m', 'Install the new-side replay adapter');
  const newSha = git(current.repoPath, 'rev-parse', 'HEAD').trim();
  const oldSha = git(legacy.repoPath, 'rev-parse', 'HEAD').trim();
  const workflows = await (await request.get(`${API_BASE}/workflows`, { headers: AUTH })).json();
  const functional = workflows.items.find(({ key }: { key: string }) => key === FUNCTIONAL_TEST_WORKFLOW_KEY);
  expect(functional).toBeDefined();
  const author = await request.post(`${API_BASE}/tasks`, {
    headers: AUTH,
    data: {
      projectId: current.id,
      workflowId: functional.id,
      requirement: '退款回放来源',
      functionalTest: { target: 'http://127.0.0.1:41234', writes: [], caseAttachmentIds: [] },
      start: false,
    },
  });
  expect(author.status()).toBe(201);
  const { id: sourceId, key: sourceKey } = await author.json();
  await queueTurn(request, current, { taskKey: sourceKey, title: '编写案例' }, [
    {
      type: 'callTool',
      name: McpToolName.TestCaseSave,
      args: {
        title: '重复转发',
        requirement: '同一流水应该只发一次',
        steps: [],
        needsClarification: '此用例的场景用于两侧回放',
        replayScenario: {
          input: { mode: 'duplicate' },
          old: { target: 'old-test', parameters: 'old' },
          new: { target: 'new-test', parameters: 'new' },
          ignore: [
            { path: '/response/serial', reason: '生成序号不同' },
            { path: '/downstreamCalls/0/trace', reason: '内部追踪标记' },
          ],
          tolerances: [{ path: '/response/amount', maxDelta: 1, reason: '舍入' }],
        },
      },
    },
    { type: 'hang' },
  ]);
  try {
    expect((await request.post(`${API_BASE}/tasks/${sourceId}/start`, { headers: AUTH })).ok()).toBe(true);
    await expect
      .poll(async () => {
        const result = await request.get(`${API_BASE}/tasks/${sourceId}/functional-test`, { headers: AUTH });
        return result.ok() ? (await result.json()).cases.length : 0;
      })
      .toBe(1);
  } finally {
    const cancelled = await request.post(`${API_BASE}/tasks/${sourceId}/cancel`, { headers: AUTH, data: {} });
    await expect(cancelled).toBeOK();
    expect(await cancelled.json()).toMatchObject({ status: TaskStatus.Cancelled, activeAttempts: [] });
  }
  await page.goto(`/projects/${current.id}`);
  await page.getByLabel('回放命令', { exact: true }).fill('node replay.mjs');
  await page.getByRole('button', { name: '保存修改' }).click();
  await expect
    .poll(
      async () =>
        (await (await request.get(`${API_BASE}/projects/${current.id}`, { headers: AUTH })).json()).replayCommand,
    )
    .toBe('node replay.mjs');

  const evidence = [
    { side: ComparisonSide.Old, path: 'package.json', line: 1 },
    { side: ComparisonSide.New, path: 'replay.mjs', line: 1 },
  ];
  const turn = (title: string, comparison: object) =>
    queueTurn(request, current, { title }, [
      {
        type: 'callTool',
        name: McpToolName.SubmitResult,
        args: { summary: title, comparison },
      },
    ]);
  await turn('交易清单', {
    stage: ComparisonStep.Inventory,
    rows: [
      { oldId: 'OLD', newId: 'NEW', status: TransactionMapping.Mapped, evidence },
      { oldId: 'OLD', newId: 'NEW-PARTIAL', status: TransactionMapping.Mapped, evidence },
    ],
    gaps: [],
  });
  await turn('规则对照', {
    stage: ComparisonStep.Rules,
    rows: [1, 2].map((row) => ({ row, comparison: '退款入口保持映射', evidence })),
  });
  const submitReport = (verdict: string, full = false) =>
    turn('比对报告', {
      stage: ComparisonStep.Report,
      rows: [
        { row: 1, verdict, evidenceType: ComparisonEvidenceType.Replayed, reason: '两侧的下游记录', evidence },
        ...(full
          ? [
              {
                row: 2,
                verdict: ComparisonVerdict.Same,
                evidenceType: ComparisonEvidenceType.Static,
                reason: '静态对照',
                evidence,
              },
            ]
          : []),
      ],
    });
  await submitReport(ComparisonVerdict.SuspectedRegression, true);
  await page.goto('/');
  await page.getByRole('button', { name: '直接开始' }).click();
  await page.getByRole('button', { name: '更多流程' }).click();
  await page.getByRole('button', { name: '新老系统业务比对' }).click();
  for (const [label, project] of [
    ['新系统', current],
    ['老系统', legacy],
  ] as const) {
    await page.getByRole('button', { name: label, exact: true }).click();
    await page
      .getByRole('menu', { name: label })
      .getByRole('menuitemradio', { name: project.name, exact: true })
      .click();
  }
  await page.getByText('场景回放 · 0', { exact: true }).click();
  await page.getByLabel('来源功能测试任务').selectOption(sourceId);
  await page.getByRole('checkbox', { name: '重复转发 · v1' }).check();
  await page.getByRole('textbox', { name: '老交易标识' }).fill('OLD');
  await page.getByRole('textbox', { name: '需求' }).fill('核对重复转发');
  await page.screenshot({ animations: 'disabled', path: info.outputPath('b3-source-light.png') });
  await page.getByRole('button', { name: /^开始 / }).click();
  await page.getByText('已选场景 · 1', { exact: true }).click();
  await page.getByRole('combobox', { name: /重复转发 · v1/ }).selectOption({ label: '第 1 行 · OLD → NEW' });
  await page.getByRole('button', { name: '确认并继续' }).click();
  const replay = page.getByRole('region', { name: '场景回放' });
  await expect(page.getByRole('region', { name: '比对报告' }).getByText('NEW-PARTIAL', { exact: true })).toBeVisible({
    timeout: TASK_RUN_TIMEOUT_MS,
  });
  const comparison = page.getByRole('region', { name: '比对报告' });
  const compared = comparison.getByRole('row').filter({ has: page.getByText('NEW', { exact: true }) });
  await expect(compared).toContainText('疑似回归');
  await expect(compared).toContainText('实测');
  await expect(replay.getByText('/downstreamCalls/1', { exact: true })).toBeVisible({ timeout: TASK_RUN_TIMEOUT_MS });
  await replay.getByRole('combobox', { name: '处置' }).selectOption('fix');
  await replay.getByRole('textbox', { name: '处置理由' }).fill('防止重复转发');
  await replay.getByRole('button', { name: '保存处置' }).click();
  await expect(replay.getByText('需修复 · 防止重复转发')).toBeVisible();
  const output = replay.getByText('查看两侧输出', { exact: true });
  await output.click();
  await expect(replay.getByText('部署构建 · old-build')).toBeVisible();
  await expect(replay.getByText('部署构建 · new-build')).toBeVisible();
  await output.click();
  await expect(replay.getByText('老侧 · 下游调用 1 次')).toBeVisible();
  await expect(replay.getByText('新侧 · 下游调用 2 次')).toBeVisible();
  await patchSettings(request, { 'ui.theme': ThemeId.Default });
  await expect(page.locator('html')).toHaveAttribute('data-theme', ThemeId.Default);
  await replay.screenshot({ animations: 'disabled', path: info.outputPath('b3-report-dark.png') });
  const taskId = new URL(page.url()).pathname.split('/').at(-1);
  const comparisonTask = await request.get(`${API_BASE}/tasks/${taskId}`, { headers: AUTH });
  expect(comparisonTask.ok()).toBe(true);
  const replayReport = (await comparisonTask.json()).comparisonReplayReport;
  await queueAssistantTurn(request, [
    appTool('comparison_repair', {
      taskId,
      nodeId: replayReport.nodeId,
      selection: [{ sceneId: replayReport.evidence[0].id, path: '/downstreamCalls/1' }],
    }),
  ]);
  await page.getByRole('button', { name: /打开助手/ }).click();
  const assistant = page.getByRole('complementary', { name: '应用助手' });
  await newConversation(assistant);
  const message = assistant.getByLabel('发给助手的消息');
  await message.fill('按此差异创建修复任务');
  await message.press('ControlOrMeta+Enter');
  const card = assistant.getByTestId('confirmation-card');
  await expect(card).toContainText('按回放差异创建修复任务');
  await expect(card).toContainText('核对重复转发');
  await expect(card).toContainText('比对报告');
  await expect(card).not.toContainText(replayReport.nodeId);
  await card.getByRole('button', { name: '取消', exact: true }).click();
  await page.keyboard.press('ControlOrMeta+j');

  writeFileSync(join(current.repoPath, 'repaired.txt'), 'fixed');
  git(current.repoPath, 'add', 'repaired.txt');
  git(current.repoPath, 'commit', '-m', 'Repair fixture forwarding');
  const fixed = git(current.repoPath, 'rev-parse', 'HEAD').trim();
  await submitReport(ComparisonVerdict.Same);
  await replay.getByRole('checkbox', { name: '/downstreamCalls/1' }).check();
  await replay.getByRole('textbox', { name: '修复后的新系统提交或分支' }).fill(fixed);
  await replay.getByRole('button', { name: '复测', exact: true }).click();
  await expect(replay.getByText('重复转发 · v1 · 两侧回放一致')).toBeVisible({ timeout: TASK_RUN_TIMEOUT_MS });
  await expect(compared).toContainText('一致');
  await expect(compared).toContainText('实测');
  await expect(replay.getByText('/downstreamCalls/1', { exact: true })).toHaveCount(0);
  await expect(replay.getByRole('link', { name: '来源报告' })).toBeVisible();
  await expect(replay.getByText(`静态规则引用提交 ${newSha}`)).toBeVisible();
  await expect(page.getByText(oldSha, { exact: true })).toBeVisible();
  await expect(page.getByText(fixed, { exact: true })).toBeVisible();
});
