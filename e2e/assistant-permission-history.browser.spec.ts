import { type AssistantHistoryPage, ThemeId, TranscriptEntryKind } from '@aw/shared';
import { expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import { createProject, patchSettings, queueAssistantTurn } from './helpers.ts';

test('原生权限答复与申请一一对应，刷新后可核对范围，缺少答复时明确未知', async ({ page, request }, info) => {
  const project = await createProject(request, null);
  const saved = await (await request.get(`${API_BASE}/settings`, { headers: AUTH })).json();
  try {
    await patchSettings(request, { 'ui.theme': ThemeId.Codex });
    await page.setViewportSize({ width: 1500, height: 900 });
    await page.goto(`/?assistantProjectId=${project.id}`);
    const stream = page.getByTestId('home-messages');
    const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
    const card = stream.getByLabel('助手请求权限');
    const rows = stream.locator('summary').filter({ hasText: '查看历史授权请求' });
    const steps = [
      ['echo synthetic', '拒绝', '已拒绝操作'],
      ['echo once', '允许一次', '已允许本次操作'],
      ['echo session', '本对话内允许', '已允许当前会话'],
    ] as const;
    for (const [index, [command, button, outcome]] of steps.entries()) {
      await queueAssistantTurn(request, [
        {
          type: 'permission',
          permission: 'bash',
          patterns: [command],
          ...(button === '本对话内允许' && { input: { command } }),
        },
        { type: 'text', text: '已处理' },
      ]);
      await input.fill('测试临时请求');
      await input.press('Enter');
      await card.getByRole('button', { name: button, exact: true }).click();
      await expect(stream.getByText('已处理', { exact: true })).toHaveCount(index + 1);
      await expect(rows.nth(index)).toContainText(outcome);
    }
    await page.reload();
    await expect(rows).toHaveCount(3);
    await rows.first().click();
    await page.screenshot({ path: info.outputPath('permissions.png'), animations: 'disabled' });
    for (const [index, [command, , outcome]] of steps.entries()) {
      const row = rows.nth(index);
      await expect(row).toContainText(outcome);
      if (index > 0) await row.press('Enter');
      await expect(row.locator('..').getByText(`请求权限：bash ${command}`, { exact: true })).toBeVisible();
    }
    await expect(card).toHaveCount(0);
    await page.setViewportSize({ width: 1024, height: 700 });
    await patchSettings(request, { 'ui.theme': ThemeId.Default });
    await expect(page.locator('html')).toHaveAttribute('data-theme', ThemeId.Default);
    const scope = rows
      .last()
      .locator('..')
      .getByText(/assistant[/\\]files[/\\]/);
    await scope.scrollIntoViewIfNeeded();
    await expect(scope).toBeInViewport();
    await page.screenshot({ path: info.outputPath('permissions-dark.png'), animations: 'disabled' });

    // 同范围再次询问应复用已有授权，自动允许记录并入对应工具行并显示「自动允许」角标，展开仍可核对明细。
    await queueAssistantTurn(request, [
      { type: 'permission', permission: 'bash', patterns: ['echo session'], input: { command: 'echo session' } },
      { type: 'text', text: '已复用' },
    ]);
    await input.fill('再次测试');
    await input.press('Enter');
    await expect(stream.getByText('已复用', { exact: true })).toBeVisible();
    await expect(rows).toHaveCount(3);
    const mergedTool = stream.getByTestId('assistant-action').filter({ hasText: '自动允许' });
    await expect(mergedTool).toHaveCount(1);
    const mergedSummary = mergedTool.locator(':scope > summary');
    await expect(mergedSummary).toContainText('echo session');
    await expect(card).toHaveCount(0);
    await page.reload();
    await expect(rows).toHaveCount(3);
    await expect(mergedTool).toHaveCount(1);
    await mergedSummary.click();
    await expect(mergedTool).toContainText('自动处理（已允许本次操作）');
    await expect(rows.filter({ hasText: '已允许当前会话' })).toHaveCount(1);
    await page.route('**/assistant/conversations/*/history', async (route) => {
      const response = await route.fetch();
      const data: AssistantHistoryPage = await response.json();
      await route.fulfill({
        response,
        json: { ...data, entries: data.entries.filter((entry) => entry.kind !== TranscriptEntryKind.PermissionReply) },
      });
    });
    await page.reload();
    await expect(rows.filter({ hasText: '历史结果未知' })).toHaveCount(4);
    await expect(card).toHaveCount(0);
    await rows.first().click();
    await expect(rows.first().locator('..')).toContainText('echo synthetic');
  } finally {
    await patchSettings(request, { 'ui.theme': saved['ui.theme'] });
  }
});
