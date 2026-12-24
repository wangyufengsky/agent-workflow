import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { GitReviewTarget, listGitReviewsOp, MCP_APP_TOOLS, MCP_ASSISTANT_TOOL_PREFIX, ThemeId } from '@aw/shared';
import { expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import {
  appTool,
  createProject,
  patchSettings,
  queueAssistantTurn,
  queueCodeReviewerTurn,
  TASK_RUN_TIMEOUT_MS,
} from './helpers.ts';
import { inspectPage } from './walkthrough.ts';

test('Git 审查先确认，专员跟随实际执行与停止，点击回到原报告卡片', async ({ page, request }, info) => {
  const project = await createProject(request, null);
  await writeFile(join(project.repoPath, 'package.json'), '{}\n');
  const named = await request.patch(`${API_BASE}/projects/${project.id}`, {
    headers: AUTH,
    data: { name: '退款服务' },
  });
  await expect(named).toBeOK();
  await queueCodeReviewerTurn(request, project, [{ type: 'hang' }]);
  await queueAssistantTurn(request, [
    {
      type: 'tool',
      tool: MCP_ASSISTANT_TOOL_PREFIX + MCP_APP_TOOLS,
      input: { action: 'describe', query: 'git-review' },
    },
    appTool('gitReviews_start', { id: project.id, target: { kind: GitReviewTarget.Worktree, main: true } }),
    { type: 'text', text: '请确认是否审查退款服务的主目录。' },
  ]);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1360, height: 820 });
  await page.goto('/?assistant=true');
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  await input.fill('审查退款服务主目录中的改动。');
  await input.press('ControlOrMeta+Enter');
  const stream = page.getByTestId('home-messages');
  const confirmation = stream.getByTestId('confirmation-card');
  await expect(confirmation).toContainText('等待确认');
  const tools = stream.getByTestId('assistant-action').locator('summary');
  await expect(tools.filter({ hasText: '查看工具用法' })).toContainText('Git 审查');
  const open = page.getByRole('region', { name: '对话工具' }).getByRole('button', { name: '协作 1', exact: true });
  await expect(open).toHaveCount(0);
  await confirmation.getByRole('button', { name: '确认', exact: true }).click();
  await open.click({ timeout: TASK_RUN_TIMEOUT_MS });
  const panel = page.getByRole('complementary', { name: '协作' });
  const row = panel.getByRole('button', { name: /Git 评审员.*退款服务.*main/ });
  await expect(row).toContainText('运行中');

  const reviews = await request.get(`${API_BASE}/projects/${project.id}/git/reviews`, { headers: AUTH });
  const [review] = listGitReviewsOp.output.parse(await reviews.json()).items;
  if (!review) throw new Error('Expected the created Git review');
  const stopped = await request.post(`${API_BASE}/git/reviews/${review.id}/stop`, { headers: AUTH, data: {} });
  await expect(stopped).toBeOK();
  await expect(row).toContainText('已停止');
  for (const theme of [ThemeId.Codex, ThemeId.Default]) {
    await patchSettings(request, { 'ui.theme': theme });
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    expect(await inspectPage(page)).toMatchObject({ contrast: [], overflow: [] });
    await page.screenshot({ path: info.outputPath(`review-specialist-${theme}.png`), animations: 'disabled' });
  }
  await row.click();
  const card = stream.getByTestId('entity-card').filter({ hasText: 'Git 审查' });
  await expect(card).toBeInViewport();
  await card.getByRole('button', { name: '打开', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/git/reviews/${review.id}`));
});
