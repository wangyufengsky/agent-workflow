import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { contextDetailSchema, deckSchema } from '@aw/shared';
import { type APIRequestContext, expect, type Locator, type Page, type TestInfo, test } from '@playwright/test';
import { API_BASE, AUTH } from './env.ts';
import {
  createProject,
  patchSettings,
  queueCodeReviewerTurn,
  queueWriterTurn,
  TASK_RUN_TIMEOUT_MS,
} from './helpers.ts';
import { inspectPage } from './walkthrough.ts';

test('审查只发送允许的工具，详情不显示受限项', async ({ page, request }, testInfo) => {
  const project = await createProject(request, null);
  writeFileSync(join(project.repoPath, 'totals.ts'), 'export const total = 1;\n');
  await queueCodeReviewerTurn(request, project, [
    { type: 'callTool', name: 'submit_findings', args: { summary: '已检查合计值。', findings: [] } },
  ]);
  await page.goto(`/git/${project.id}?view=changes&tab=review`);
  await page.getByRole('button', { name: '开始审查', exact: true }).click();
  const review = page.getByTestId('git-review');
  await expect(review).toContainText('已检查合计值。', { timeout: TASK_RUN_TIMEOUT_MS });
  await inspectBudget(page, request, testInfo, review, 'review', 0);
});

test('文稿保留两个提交定义，详情计入当前阶段不可用的一项', async ({ page, request }, testInfo) => {
  const project = await createProject(request, null);
  const title = '本周交付进展';
  await queueWriterTurn(request, project, [
    {
      type: 'callTool',
      name: 'submit_outline',
      args: {
        title,
        understanding: { audience: '团队同事', duration: '约五分钟', assumptions: ['了解项目背景'] },
        slides: [{ layout: 'cover', title, points: ['已交付'] }],
      },
    },
  ]);
  const created = await request.post(`${API_BASE}/decks`, {
    headers: AUTH,
    data: { projectId: project.id, brief: title, slideCount: 1 },
  });
  expect(created.status()).toBe(201);
  const { id } = deckSchema.parse(await created.json());
  await page.goto(`/ppt/${id}?details=true`);
  await expect(page.getByTestId('outline-page')).toHaveCount(1, { timeout: TASK_RUN_TIMEOUT_MS });
  const records = page.getByRole('region', { name: 'AI 记录' });
  await records.locator('summary').first().click();
  await inspectBudget(page, request, testInfo, records, 'outline', 1);
});

async function inspectBudget(
  page: Page,
  request: APIRequestContext,
  testInfo: TestInfo,
  area: Locator,
  kind: string,
  restricted: number,
) {
  const requestBudget = page.waitForResponse(
    (r) => r.request().method() === 'GET' && /\/attempts\/[^/]+\/context$/.test(new URL(r.url()).pathname),
  );
  await area.getByRole('button', { name: '上下文', exact: true }).click();
  const { toolSizes } = contextDetailSchema.parse(await (await requestBudget).json());
  if (!toolSizes) throw new Error('Missing context tool estimate');
  expect(toolSizes.toolCount).toBeGreaterThan(0);
  const context = page.getByRole('dialog', { name: '上下文详情' });
  await context.getByText('工具定义估算', { exact: true }).click();
  await expect(context).toContainText(`应用 MCP · ${toolSizes.toolCount} 项`);
  expect(toolSizes.restrictedToolCount ?? 0).toBe(restricted);
  if (restricted) {
    expect(toolSizes.restrictedToolBytes).toBeGreaterThan(0);
    await expect(context).toContainText(`受限工具 · ${toolSizes.restrictedToolCount} 项`);
    await expect(context).toContainText('受限定义占用输入空间，本次执行无权调用。');
  } else {
    expect(toolSizes.restrictedToolBytes ?? 0).toBe(0);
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
    await context.screenshot({ path: testInfo.outputPath(`execution-${kind}-${theme}.png`), animations: 'disabled' });
  }
}
