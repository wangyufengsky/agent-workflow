import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { openBeside } from './collaboration-samples.ts';
import { API_BASE, AUTH } from './env.ts';
import { createProject, patchSettings } from './helpers.ts';

test('合回卡明确展示源、目标与冲突，核对后只写入父工作区', async ({ page, request, ownConversation }, info) => {
  await page.setViewportSize({ width: 1360, height: 860 });
  const settings = await request.get(API_BASE + '/settings', { headers: AUTH });
  await expect(settings).toBeOK();
  const theme = (await settings.json())['ui.theme'];
  const project = await createProject(request, null);
  await expect(
    await request.patch(API_BASE + '/projects/' + project.id, { headers: AUTH, data: { name: '订单服务' } }),
  ).toBeOK();
  const created = await request.post(API_BASE + '/assistant/development/conversations', {
    headers: AUTH,
    data: { projectId: project.id, kind: 'isolated', agentId: 'build' },
  });
  await expect(created).toBeOK();
  const { id, workspace }: { id: string; workspace: { directory: string; branch: string } } = await created.json();
  ownConversation(id);
  const response = await request.post(API_BASE + '/assistant/conversations/' + id + '/delegations', {
    headers: AUTH,
    data: {
      requestId: randomUUID(),
      goal: '调整测试命令',
      expected: '修改项目脚本',
      agentId: 'build',
      isolated: true,
      allowWrite: true,
    },
  });
  await expect(response).toBeOK();
  const job: { childId: string; directory: string } = await response.json();
  ownConversation(job.childId);
  await page.goto('/?conversation=' + id);
  await page.getByRole('region', { name: '对话工具' }).getByRole('button', { name: '协作 1', exact: true }).click();
  const row = page
    .getByRole('complementary', { name: '协作' })
    .getByTestId('work-row')
    .filter({ hasText: '调整测试命令' });
  await expect(row.getByTestId('work-title')).toContainText('已完成');
  const file = (directory: string) => join(directory, 'package.json');
  const parent = file(workspace.directory);
  const child = file(job.directory);
  const original = await readFile(file(project.repoPath), 'utf8');
  const proposed = JSON.stringify({ scripts: { test: 'vitest run --coverage' } });
  const concurrent = JSON.stringify({ scripts: { test: 'vitest run --reporter verbose' } });
  await writeFile(child, proposed);
  await writeFile(parent, concurrent);
  await openBeside(row);
  const card = page.getByRole('region', { name: '隔离工作树改动' });
  const apply = card.getByRole('button', { name: '应用并保留' });
  await expect(card).toContainText('订单服务 · 独立工作区 · ' + workspace.branch);
  await expect(card).toContainText('合回存在冲突');
  await expect(apply).toBeDisabled();
  await expect(card.getByRole('button', { name: '应用并清理' })).toBeDisabled();
  expect(await readFile(parent, 'utf8')).toBe(concurrent);
  try {
    for (const mode of ['codex', 'default']) {
      await patchSettings(request, { 'ui.theme': mode });
      await expect(page.locator('html')).toHaveAttribute('data-theme', mode);
      await card.screenshot({ path: info.outputPath('delegation-' + mode + '.png'), animations: 'disabled' });
    }
  } finally {
    await patchSettings(request, { 'ui.theme': theme });
  }
  await card.getByRole('button', { name: '丢弃工作树' }).click();
  const confirm = page.getByRole('dialog', { name: '确定要丢弃子工作树吗？' });
  await expect(confirm).toContainText(job.directory);
  await expect(confirm).toContainText('暂存内容');
  await confirm.getByRole('button', { name: '取消' }).click();
  expect(await readFile(child, 'utf8')).toBe(proposed);
  expect(await readFile(parent, 'utf8')).toBe(concurrent);
  await card.getByText('核对目录', { exact: true }).click();
  await expect(card.getByText(job.directory, { exact: true })).toBeVisible();
  await expect(card.getByText(workspace.directory, { exact: true })).toBeVisible();
  await writeFile(parent, original);
  await card.getByRole('button', { name: '重新核对' }).click();
  await expect(apply).toBeEnabled();
  await apply.click();
  await expect(card).toContainText('已将 1 个文件应用到订单服务');
  await expect(card).toContainText('本次合回没有运行验证');
  await expect(card).toContainText('目标已包含这些改动');
  await expect(apply).toBeDisabled();
  expect(await readFile(parent, 'utf8')).toBe(proposed);
  expect(await readFile(child, 'utf8')).toBe(proposed);
  expect(await readFile(file(project.repoPath), 'utf8')).toBe(original);
});
