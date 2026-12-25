import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  assistantConversationSchema,
  DevelopmentWorkspaceKind,
  GitReviewTarget,
  gitReviewSchema,
  McpToolName,
  ThemeId,
} from '@aw/shared';
import { expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import { createProject, git, patchSettings, queueCodeReviewerTurn, TASK_RUN_TIMEOUT_MS } from './helpers.ts';
import { inspectPage } from './walkthrough.ts';

test('J24 同一基准下分开查看主目录和隔离工作区，重新审查原工作区，释放后保留报告', async ({
  page,
  request,
  ownConversation,
}) => {
  const project = await createProject(request, null);
  const named = await request.patch(`${API_BASE}/projects/${project.id}`, {
    headers: AUTH,
    data: { name: '退款服务' },
  });
  expect(named.ok(), await named.text()).toBe(true);
  const branch = 'feature/refund-rounding';
  const file = 'refund.ts';
  writeFileSync(join(project.repoPath, file), 'export const refundCents = (value: number) => value * 100;\n');
  git(project.repoPath, 'add', file);
  git(project.repoPath, 'commit', '-qm', 'Calculate refund in cents');
  const created = await request.post(`${API_BASE}/assistant/development/conversations`, {
    headers: AUTH,
    data: { projectId: project.id, kind: DevelopmentWorkspaceKind.Isolated, branch },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const { workspace, id: conversationId } = assistantConversationSchema.parse(await created.json());
  ownConversation(conversationId);
  if (!workspace) throw new Error('Missing test workspace');
  writeFileSync(
    join(project.repoPath, file),
    'export const refundCents = (value: number) => Math.floor(value * 100);\n',
  );
  writeFileSync(
    join(workspace.directory, file),
    'export const refundCents = (value: number) => Math.round(value * 100);\n',
  );
  const endpoint = `${API_BASE}/projects/${project.id}/git/reviews`;
  const queue = (repoPath: string, summary: string) =>
    queueCodeReviewerTurn(request, { ...project, repoPath }, [
      { type: 'callTool', name: McpToolName.SubmitFindings, args: { summary, findings: [] } },
    ]);
  const open = async (workspaceId?: string) => {
    const started = await request.post(endpoint, {
      headers: AUTH,
      data: { target: { kind: GitReviewTarget.Worktree, workspaceId } },
    });
    expect(started.ok(), await started.text()).toBe(true);
    const report = gitReviewSchema.parse(await started.json());
    await page.goto(`/git/reviews/${report.id}`);
    return report;
  };

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await patchSettings(request, { 'ui.theme': ThemeId.Codex });
  const panel = page.getByTestId('git-review');
  const verdict = panel.getByTestId('git-review-verdict');
  await queue(project.repoPath, '主目录的检查结果');
  await open();
  await expect(verdict).toContainText('主目录的检查结果', { timeout: TASK_RUN_TIMEOUT_MS });

  const mainRequests: string[] = [];
  page.on('request', (req) => {
    const { pathname } = new URL(req.url());
    if (/\/git\/(status|changes|branches)$/.test(pathname)) mainRequests.push(pathname);
  });
  await queue(workspace.directory, '已检查退款逻辑与金额边界。');
  const original = await open(workspace.id);
  await expect(verdict).toContainText('已检查退款逻辑与金额边界。', { timeout: TASK_RUN_TIMEOUT_MS });
  await expect(panel).toContainText('隔离工作区');
  await expect(panel).toContainText(workspace.id);
  await expect(page.getByTestId('git-status')).toHaveCount(0);
  const history = panel.getByRole('combobox', { name: 'AI 审查' });
  await expect(history).toHaveCount(0);
  const files = panel.getByText('审查开始时的改动（1）');
  await files.click();
  expect(await inspectPage(page)).toMatchObject({ contrast: [], overflow: [] });
  await page.screenshot({ path: 'screenshots/git-review-workspace-light.png', animations: 'disabled' });
  await panel.getByRole('button', { name: /refund\.ts/ }).click();
  const evidence = page.getByRole('dialog', { name: /审查源码证据/ });
  await expect(evidence).toContainText('Math.round');
  await expect(evidence).not.toContainText('Math.floor');
  await evidence.getByRole('button', { name: '关闭' }).click();

  await queue(workspace.directory, '在原隔离目录完成复查。');
  const again = page.waitForResponse((res) => res.url() === endpoint && res.request().method() === 'POST');
  await panel.getByRole('button', { name: '重新审查' }).click();
  const second = gitReviewSchema.parse(await (await again).json());
  expect(second.workspaceId).toBe(workspace.id);
  await expect(verdict).toContainText('在原隔离目录完成复查。', { timeout: TASK_RUN_TIMEOUT_MS });
  await expect(history.locator('option')).toHaveCount(2);
  await history.selectOption(original.id);
  await expect(verdict).toContainText('已检查退款逻辑与金额边界。');

  git(workspace.directory, 'restore', file);
  const released = await request.delete(`${API_BASE}/assistant/development/workspaces/${workspace.id}`, {
    headers: AUTH,
  });
  expect(released.ok(), await released.text()).toBe(true);
  await patchSettings(request, { 'ui.theme': ThemeId.Default });
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.goto(`/git/${project.id}?view=changes&tab=review&review=${original.id}`);
  await expect(panel).toContainText('无法核对原工作区');
  await expect(panel.getByRole('button', { name: '重新审查' })).toHaveCount(0);
  await expect(verdict).toContainText('已检查退款逻辑与金额边界。');
  expect(await inspectPage(page)).toMatchObject({ contrast: [], overflow: [] });
  await page.screenshot({ path: 'screenshots/git-review-workspace-dark.png', animations: 'disabled' });
  await files.click();
  await panel.getByRole('button', { name: /refund\.ts/ }).click();
  await expect(evidence).toContainText('此版本的源码证据不可用');
  await evidence.getByRole('button', { name: '旧版源码' }).click();
  await expect(evidence).toContainText('refundCents');
  await expect(evidence).not.toContainText('Math.round');
  expect(mainRequests).toEqual([]);
  await evidence.getByRole('button', { name: '关闭' }).click();
  await page.getByRole('link', { name: '返回项目主目录' }).click();
  await expect(page.getByTestId('git-status')).toBeVisible();
  await page.getByRole('button', { name: 'AI 审查改动' }).click();
  await expect(verdict).toContainText('主目录的检查结果');
  await expect(history).toHaveCount(0);
});
