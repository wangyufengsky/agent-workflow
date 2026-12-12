import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import { createProject, patchSettings } from './helpers.ts';

test('从项目建独立工作区，切换和编辑角色，保留本地文件并显式释放', async ({ page, request }) => {
  await patchSettings(request, { 'ui.theme': 'codex' });
  const project = await createProject(request, null);
  const original = join(project.repoPath, '本地草稿.txt');
  await writeFile(original, '保留我的草稿');
  await writeFile(join(project.repoPath, 'opencode.json'), '{}');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const dialog = page.getByRole('dialog');
  const start = () => dialog.getByRole('button', { name: '新建开发对话', exact: true }).click();
  await button(`在 ${project.name} 新建开发对话`).click();
  await expect(dialog).toContainText(project.repoPath);
  await expect(dialog.getByRole('radio', { name: '独立工作区' })).toBeChecked();
  await expect(dialog).toContainText('本地草稿.txt');
  await expect(dialog).toContainText('opencode.json');
  await button('信任项目配置').click();
  await button('撤销信任').click();
  await expect(dialog.getByRole('button', { name: '信任项目配置' })).toBeEnabled();
  const creation = page.waitForResponse(
    (r) => r.url().endsWith('/assistant/development/conversations') && r.request().method() === 'POST',
  );
  await start();
  const { id, workspace }: { id: string; workspace: { directory: string } } = await (await creation).json();
  try {
    expect(existsSync(join(workspace.directory, '本地草稿.txt'))).toBe(false);
    await button('Plan').click();
    const agent = (name: string) => dialog.locator('section').filter({ has: page.getByText(name, { exact: true }) });
    await agent('Build').getByRole('button', { name: '选择', exact: true }).click();
    await button('Build').click();
    await button('新建 Agent').click();
    await dialog.getByLabel('名称').fill('项目巡检');
    await dialog.getByLabel('说明').fill('检查代码风格');
    await dialog.getByLabel('基础角色').selectOption('readonly');
    await dialog.getByLabel('补充指令').fill('给出路径');
    await button('保存').click();
    await agent('项目巡检').getByRole('button', { name: '选择', exact: true }).click();
    await expect(button('项目巡检')).toBeVisible();
    await page.reload();
    await button('项目巡检').click();
    await agent('项目巡检').getByRole('button', { name: '编辑', exact: true }).click();
    await expect(dialog.getByLabel('基础角色')).toHaveValue('readonly');
    await dialog.getByLabel('名称').fill('工作区巡检');
    await button('保存').click();
    await button('关闭').click();
    await expect(button('工作区巡检')).toBeVisible();
    const dirty = join(workspace.directory, '需要保留.txt');
    await writeFile(dirty, '不要覆盖');
    await writeFile(join(project.repoPath, '.git', 'info', 'exclude'), 'dist/\n');
    await mkdir(join(workspace.directory, 'dist'));
    await writeFile(join(workspace.directory, 'dist', 'app.js'), 'bundle');
    const local = join(workspace.directory, 'dist', '.env');
    await writeFile(local, 'private');
    await button('更改工作区').click();
    await button('释放工作区').click();
    await expect(button('确认释放')).toBeDisabled();
    await expect(dialog).toContainText('需要保留.txt');
    await expect(dialog.getByRole('link', { name: '查看变更' })).toBeVisible();
    await expect(dialog.getByText('dist/.env', { exact: true })).toBeVisible();
    await button('保留工作区').click();
    expect(await readFile(local, 'utf8')).toBe('private');
    await rename(dirty, join(project.repoPath, '需要保留.txt'));
    await button('释放工作区').click();
    await button('刷新').click();
    await expect(dialog).toContainText('请先把上方本地文件移到工作区外');
    await expect(button('确认释放')).toBeDisabled();
    await rename(local, join(project.repoPath, '.env'));
    await button('刷新').click();
    await expect(button('确认释放')).toBeEnabled();
    await expect(dialog.getByText('dist/', { exact: true })).toBeVisible();
    await expect(dialog).toContainText('将一并移除以下目录中的依赖和构建产物');
    await button('确认释放').scrollIntoViewIfNeeded();
    await dialog
      .locator('section')
      .filter({ has: page.getByRole('button', { name: '确认释放', exact: true }) })
      .screenshot({
        path: test.info().outputPath('workspace-release-light.png'),
        animations: 'disabled',
      });
    await button('确认释放').click();
    expect(await readFile(join(project.repoPath, '.env'), 'utf8')).toBe('private');
    await expect(dialog.getByText('已有独立工作区')).toHaveCount(0);
    await button('取消').click();
    await expect(page.getByText(/工作区已释放/).first()).toBeVisible();
    expect(existsSync(workspace.directory)).toBe(false);
    expect(await readFile(original, 'utf8')).toBe('保留我的草稿');
  } finally {
    const removed = await request.delete(`${API_BASE}/assistant/conversations/${id}`, { headers: AUTH });
    expect(removed.ok()).toBe(true);
  }
});
