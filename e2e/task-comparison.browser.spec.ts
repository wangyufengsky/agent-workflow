import { ThemeId } from '@aw/shared';
import { expect, test } from '@playwright/test';
import { createProject, git, patchSettings, queueTurn, submitResult, TASK_RUN_TIMEOUT_MS } from './helpers.ts';

test.afterEach(({ request }) => patchSettings(request, { 'ui.theme': ThemeId.Codex }));

test('比对任务表单选择两个项目与版本，详情展示固定的两侧提交', async ({ page, request }, info) => {
  await patchSettings(request, { 'ui.theme': ThemeId.Codex, 'ui.mode': 'simple' });
  const current = await createProject(request, null);
  const legacy = await createProject(request, null);
  const newCommit = git(current.repoPath, 'rev-parse', 'HEAD');
  git(legacy.repoPath, 'commit', '--allow-empty', '-m', 'Legacy baseline');
  const oldCommit = git(legacy.repoPath, 'rev-parse', 'HEAD');
  git(current.repoPath, 'tag', 'comparison-baseline');
  await queueTurn(request, current, { title: '交易清单' }, [submitResult('已梳理两侧交易入口')]);

  await page.goto('/');
  await page.getByRole('button', { name: '直接开始' }).click();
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
  await start.click();

  await expect(page.getByTestId('result-card')).toBeVisible({ timeout: TASK_RUN_TIMEOUT_MS });
  await expect(page.getByText(newCommit, { exact: true })).toBeVisible();
  await expect(page.getByText(oldCommit, { exact: true })).toBeVisible();
  await patchSettings(request, { 'ui.theme': ThemeId.Default });
  await expect(page.locator('html')).toHaveAttribute('data-theme', ThemeId.Default);
  await page.screenshot({ animations: 'disabled', path: info.outputPath('comparison-dark.png') });
});
