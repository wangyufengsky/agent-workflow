import { readFile } from 'node:fs/promises';
import {
  ComparisonEvidenceType,
  ComparisonSide,
  ComparisonStep,
  ComparisonVerdict,
  ThemeId,
  TransactionMapping,
} from '@aw/shared';
import { expect, test } from '@playwright/test';
import { addFromMenu, createProject, git, patchSettings, queueTurn, TASK_RUN_TIMEOUT_MS } from './helpers.ts';

test.afterEach(({ request }) => patchSettings(request, { 'ui.theme': ThemeId.Codex }));

test('固定两侧提交、编辑交易清单并按确认范围查看和筛选比对报告', async ({ page, request }, info) => {
  await page.setViewportSize({ width: 1280, height: 980 });
  await patchSettings(request, { 'ui.theme': ThemeId.Codex });
  const current = await createProject(request, null);
  const legacy = await createProject(request, null);
  const newCommit = git(current.repoPath, 'rev-parse', 'HEAD');
  git(legacy.repoPath, 'commit', '--allow-empty', '-m', 'Legacy baseline');
  const oldCommit = git(legacy.repoPath, 'rev-parse', 'HEAD');
  git(current.repoPath, 'tag', 'comparison-baseline');
  const confirmedPath = `legacy/${'nested-directory/'.repeat(12)}confirmed-refund.sql`;
  const evidence = [
    { side: ComparisonSide.Old, path: 'legacy/refund.sql', line: 12 },
    { side: ComparisonSide.New, path: 'src/refund.ts', line: 24 },
  ];
  await queueTurn(request, current, { title: '交易清单' }, [
    {
      type: 'callTool',
      name: 'submit_result',
      args: {
        summary: '已梳理两侧交易入口',
        comparison: {
          stage: ComparisonStep.Inventory,
          rows: [
            { oldId: 'OLD01', newId: 'NEW01', status: TransactionMapping.Mapped, evidence },
            { oldId: 'OLD02', newId: null, status: TransactionMapping.Retired, evidence: [evidence[0]] },
            { oldId: null, newId: 'NEW03', status: TransactionMapping.Added, evidence: [evidence[1]] },
          ],
          gaps: ['早期批次归档缺失'],
        },
      },
    },
  ]);
  await queueTurn(request, current, { title: '规则对照' }, [
    {
      type: 'callTool',
      name: 'submit_result',
      args: {
        summary: '已对照两笔交易规则',
        comparison: {
          stage: ComparisonStep.Rules,
          rows: [
            { row: 1, comparison: '退款金额校验一致', evidence },
            { row: 3, comparison: '新增超时重试，老侧无对应规则', evidence: [evidence[1]] },
            { row: 4, comparison: '部分退款独立映射', evidence },
          ],
        },
      },
    },
  ]);
  await queueTurn(request, current, { title: '比对报告' }, [
    {
      type: 'callTool',
      name: 'submit_result',
      args: {
        summary: '业务规则比对完成',
        comparison: {
          stage: ComparisonStep.Report,
          rows: [
            {
              row: 1,
              verdict: ComparisonVerdict.Same,
              evidenceType: ComparisonEvidenceType.Static,
              reason: '两侧路径均校验原交易金额',
              evidence,
            },
            {
              row: 3,
              verdict: ComparisonVerdict.InsufficientEvidence,
              evidenceType: ComparisonEvidenceType.Historical,
              reason: '历史记录缺少完整响应',
              evidence: [evidence[1]],
            },
            {
              row: 4,
              verdict: ComparisonVerdict.InsufficientEvidence,
              evidenceType: ComparisonEvidenceType.Static,
              reason: '部分退款需要更多材料',
              evidence,
            },
          ],
        },
      },
    },
  ]);

  await page.goto('/');
  await addFromMenu(page, '直接开始');
  await page.getByRole('button', { name: '更多流程' }).click();
  await page.getByRole('button', { name: '新老系统业务比对' }).click();
  await page.getByRole('button', { name: '新系统', exact: true }).click();
  await page
    .getByRole('menu', { name: '新系统' })
    .getByRole('menuitemradio', { name: current.name, exact: true })
    .click();
  await page.getByLabel('新系统版本').fill('comparison-baseline');
  await page.getByRole('textbox', { name: '需求' }).fill('梳理入口映射');
  const start = page.getByRole('button', { name: /^开始 / });
  await expect(start).toBeDisabled();
  await page.getByRole('button', { name: '老系统', exact: true }).click();
  await page
    .getByRole('menu', { name: '老系统' })
    .getByRole('menuitemradio', { name: legacy.name, exact: true })
    .click();
  await page.getByLabel('老系统版本').fill(oldCommit);
  await page.screenshot({ animations: 'disabled', path: info.outputPath('comparison-light.png') });
  const options = page.getByRole('button', { name: '更多选项' });
  await options.click();
  await page.getByRole('switch', { name: '运行前让我确认计划' }).check();
  await options.click();
  await start.click();

  await page.getByRole('button', { name: '编辑计划' }).click();
  const editor = page.getByTestId('plan-editor');
  for (const stage of Object.values(ComparisonStep)) {
    await editor.getByTestId(`step-${stage}`).click();
    await expect(editor.getByText('这个步骤已锁定，只能查看。')).toBeVisible();
  }
  await editor.getByRole('button', { name: '放弃修改' }).click();
  await page.getByRole('button', { name: '确认并开始' }).click();

  const review = page.getByRole('table', { name: '确认交易表' });
  await expect(review).toBeVisible({ timeout: TASK_RUN_TIMEOUT_MS });
  // 出现验收侧栏后画布变窄，先让待查看的规则节点回到可见范围。
  const canvas = page.getByRole('region', { name: '任务进度画布' });
  await canvas.getByRole('button', { name: '适应画布' }).click();
  const rules = canvas.getByTestId(`step-${ComparisonStep.Rules}`);
  await expect(rules).toBeInViewport({ ratio: 1 });
  await rules.click();
  await page.getByRole('dialog').getByRole('button', { name: '关闭' }).click();
  await expect(page.getByTestId('task-side').getByRole('link', { name: '完整详情' })).toBeVisible();
  await expect(page.getByRole('button', { name: '跳过', exact: true })).toHaveCount(0);
  const mapped = review.getByRole('row').nth(1);
  await mapped.getByRole('textbox', { name: '新交易标识' }).fill('NEW-REFUND');
  await mapped.getByRole('textbox', { name: '文件' }).first().fill(confirmedPath);
  await mapped.getByRole('spinbutton', { name: '行号' }).first().fill('39');
  await review.getByRole('row').nth(2).getByRole('checkbox', { name: '纳入比对' }).uncheck();
  const add = page.getByRole('button', { name: '添加交易' });
  await add.click();
  const split = review.getByRole('row').nth(4);
  await split.getByRole('textbox', { name: '老交易标识' }).fill('OLD01');
  await split.getByRole('textbox', { name: '新交易标识' }).fill('NEW-PARTIAL');
  await split.getByRole('combobox', { name: '映射状态' }).selectOption(TransactionMapping.Mapped);
  await split.getByRole('textbox', { name: '文件' }).fill('legacy/refund.sql');
  await split.getByRole('button', { name: '添加依据' }).click();
  await split.getByRole('combobox', { name: '系统', exact: true }).last().selectOption(ComparisonSide.New);
  await split.getByRole('textbox', { name: '文件' }).last().fill('src/partial-refund.ts');
  await split.getByRole('spinbutton', { name: '行号' }).last().fill('54');
  await add.click();
  await review.getByRole('row').nth(5).getByRole('button', { name: '删除交易' }).click();
  await expect(review.getByRole('row')).toHaveCount(5);
  await page.screenshot({ animations: 'disabled', path: info.outputPath('b2-inventory-light.png') });
  await page.getByRole('button', { name: '确认并继续' }).click();
  const report = page.getByRole('region', { name: '比对报告' });
  await expect(report).toBeVisible({ timeout: TASK_RUN_TIMEOUT_MS });
  await expect(report.getByText('NEW-REFUND', { exact: true })).toBeVisible();
  const firstRow = report.getByRole('row').filter({ hasText: 'NEW-REFUND' });
  await expect(firstRow.getByRole('cell', { name: '已映射', exact: true })).toBeVisible();
  const mappingPath = report.getByText(`${confirmedPath}:39`, { exact: true });
  await expect(mappingPath).toBeHidden();
  await report.getByText('规则与依据', { exact: true }).first().click();
  await expect(mappingPath).toBeVisible();
  const sourceWidth = await mappingPath.evaluate((element) => element.parentElement?.clientWidth ?? 0);
  expect(sourceWidth).toBeGreaterThan(300);
  await page.setViewportSize({ width: 680, height: 900 });
  await expect(mappingPath).toBeVisible();
  expect(await report.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await page.setViewportSize({ width: 1280, height: 980 });
  await expect(report.getByText('OLD02', { exact: true })).toHaveCount(0);
  await report.getByText('清点缺口 · 1', { exact: true }).click();
  await expect(report.getByText('早期批次归档缺失')).toBeVisible();
  await expect(report.getByText('NEW-PARTIAL', { exact: true })).toBeVisible();
  await report.getByText('规则与依据', { exact: true }).last().click();
  await expect(report.getByText('src/partial-refund.ts:54', { exact: true })).toBeVisible();
  const scope = report.getByText('范围：4 笔中的 3 笔已选交易');
  await expect(scope).toBeVisible();
  await report.screenshot({ animations: 'disabled', path: info.outputPath('comparison-report-light.png') });
  await report.getByLabel('判定').selectOption(ComparisonVerdict.Same);
  await expect(report.getByText('NEW03', { exact: true })).toHaveCount(0);
  await expect(scope).toBeVisible();
  const downloading = page.waitForEvent('download');
  await report.getByRole('button', { name: '导出完整报告' }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toMatch(/比对报告\.md$/);
  const document = await readFile(await download.path(), 'utf8');
  for (const text of [
    newCommit,
    oldCommit,
    '业务规则比对完成',
    '早期批次归档缺失',
    'NEW-REFUND',
    'NEW03',
    '历史记录缺少完整响应',
    '部分退款独立映射',
    `${confirmedPath}:39`,
  ])
    expect(document).toContain(text);
  expect(document).not.toContain('OLD02');
  await report.getByLabel('判定').selectOption('');
  await report.getByLabel('证据类型').selectOption(ComparisonEvidenceType.Historical);
  await expect(report.getByText('NEW03', { exact: true })).toBeVisible();
  await expect(report.getByText('NEW-REFUND', { exact: true })).toHaveCount(0);
  await report.getByLabel('证据类型').selectOption('');
  await expect(page.getByText(newCommit, { exact: true })).toBeVisible();
  await expect(page.getByText(oldCommit, { exact: true })).toBeVisible();
  await patchSettings(request, { 'ui.theme': ThemeId.Default });
  await expect(page.locator('html')).toHaveAttribute('data-theme', ThemeId.Default);
  await report.screenshot({ animations: 'disabled', path: info.outputPath('b2-report-dark.png') });
});
