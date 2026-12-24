import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { contextDetailSchema } from '@aw/shared';
import { expect, test } from '@playwright/test';
import { createProject, patchSettings, queueCodeReviewerTurn, TASK_RUN_TIMEOUT_MS } from './helpers.ts';
import { inspectPage } from './walkthrough.ts';

test('审查会话区分可用工具与额外传给模型的受限定义', async ({ page, request }, testInfo) => {
  const project = await createProject(request, null);
  writeFileSync(join(project.repoPath, 'totals.ts'), 'export const total = 1;\n');
  await queueCodeReviewerTurn(request, project, [
    { type: 'callTool', name: 'submit_findings', args: { summary: '已检查合计值。', findings: [] } },
  ]);
  await page.goto(`/git/${project.id}?view=changes&tab=review`);
  await page.getByRole('button', { name: '开始审查', exact: true }).click();
  const review = page.getByTestId('git-review');
  await expect(review).toContainText('已检查合计值。', { timeout: TASK_RUN_TIMEOUT_MS });
  const requestBudget = page.waitForResponse(
    (r) => r.request().method() === 'GET' && /\/attempts\/[^/]+\/context$/.test(new URL(r.url()).pathname),
  );
  await review.getByRole('button', { name: '上下文', exact: true }).click();
  const { toolSizes } = contextDetailSchema.parse(await (await requestBudget).json());
  if (!toolSizes) throw new Error('Missing context tool estimate');
  expect(toolSizes.toolCount).toBeGreaterThan(0);
  const context = page.getByRole('dialog', { name: '上下文详情' });
  await context.getByText('工具定义估算', { exact: true }).click();
  await expect(context).toContainText(`应用 MCP · ${toolSizes.toolCount} 项`);
  if (toolSizes.restrictedToolCount) {
    await expect(context).toContainText(`受限工具 · ${toolSizes.restrictedToolCount} 项`);
    await expect(context).toContainText('受限定义占用输入空间，本次执行无权调用。');
  } else {
    await expect(context).not.toContainText('受限工具');
  }
  for (const [theme, width, height] of [
    ['codex', 1440, 900],
    ['default', 1024, 768],
  ] as const) {
    await patchSettings(request, { 'ui.theme': theme });
    await page.setViewportSize({ width, height });
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    const report = await inspectPage(page);
    expect(report.overflow).toEqual([]);
    expect(report.contrast).toEqual([]);
    await context.screenshot({ path: testInfo.outputPath(`restricted-tools-${theme}.png`), animations: 'disabled' });
  }
});
