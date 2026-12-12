import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import { createProject, git, patchSettings, queueAssistantTurn } from './helpers.ts';

test('从讨论选取材料，取消不建任务，重复确认回到同一草稿，任务与消息可往返', async ({ page, request }) => {
  await patchSettings(request, { 'ui.theme': 'codex' });
  const project = await createProject(request, null);
  await queueAssistantTurn(request, [{ type: 'text', text: '建议增加总价的回归测试' }]);
  await page.goto('/?assistantProjectId=' + project.id);
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  await input.fill('修复购物车总价');
  await input.press('ControlOrMeta+Enter');
  await expect(page.getByTestId('home-messages')).toContainText('建议增加总价的回归测试');
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const dialog = page.getByRole('dialog', { name: '转为任务' });
  const requirement = dialog.getByLabel('需求', { exact: true });
  const tasks = async () => {
    const r = await request.get(API_BASE + '/tasks', { headers: AUTH, params: { projectId: project.id } });
    expect(r.ok()).toBe(true);
    return (await r.json()).items;
  };
  await page.setViewportSize({ width: 1024, height: 700 });
  await page.getByRole('region', { name: '对话工具' }).getByRole('button', { name: /^协作/ }).click();
  await button('转为任务').click();
  await expect(dialog).toContainText('起始提交');
  await expect(dialog).toContainText('流程角色');
  await expect(requirement).toHaveValue('修复购物车总价');
  await requirement.fill('这次先不提交');
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  expect(await tasks()).toHaveLength(0);
  const save = async () => {
    await button('转为任务').click();
    await dialog.getByText('从讨论中添加').click();
    await dialog.getByRole('button', { name: '加入需求' }).last().click();
    await expect(requirement).toHaveValue(/建议增加总价的回归测试/);
    await requirement.fill('实现总价检查并验证回归');
    await dialog.getByRole('button', { name: '保存草稿' }).click();
    await expect(page.getByRole('heading', { name: '实现总价检查并验证回归' })).toBeVisible();
  };
  await save();
  const first = page.url();
  await page.getByRole('link', { name: '返回原讨论' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(
    page
      .getByTestId('home-messages')
      .locator('[data-message-key]')
      .filter({ hasText: '建议增加总价的回归测试' })
      .locator('[data-source-seq]'),
  ).toBeFocused();
  await expect(page.getByText('关联任务', { exact: false })).toBeVisible();
  await save();
  expect(page.url()).toBe(first);
  expect(await tasks()).toHaveLength(1);
});

test('转任务打开时读取开发目录，提交移动后更新基准仍保留需求与已选资料', async ({ request, page }) => {
  await patchSettings(request, { 'ui.theme': 'dracula' });
  const project = await createProject(request, null);
  const created = await request.post(`${API_BASE}/assistant/development/conversations`, {
    headers: AUTH,
    data: { projectId: project.id, kind: 'direct' },
  });
  expect(created.status()).toBe(201);
  const { id }: { id: string } = await created.json();
  try {
    const message = await request.post(`${API_BASE}/assistant/conversations/${id}/messages`, {
      headers: AUTH,
      data: { text: '核对转任务基准', context: { page: 'home', params: {} } },
    });
    expect(message.ok()).toBe(true);
    await page.goto(`/?conversation=${id}`);
    await page.getByRole('region', { name: '对话工具' }).getByRole('button', { name: /^协作/ }).click();
    const transfer = page.getByRole('button', { name: '转为任务', exact: true });
    await expect(transfer).toBeVisible();
    const gitHere = (...args: string[]) => git(project.repoPath, ...args);
    gitHere('checkout', '-b', 'feature-demo');
    gitHere('commit', '--allow-empty', '-m', 'feature');
    const initial = gitHere('rev-parse', 'HEAD');
    await writeFile(join(project.repoPath, 'sample.md'), 'working note');
    await transfer.click();
    const dialog = page.getByRole('dialog', { name: '转为任务' });
    const button = (name: string) => dialog.getByRole('button', { name, exact: true });
    const ref = dialog.getByLabel('起始分支、标签或提交');
    await expect(ref).toHaveValue('feature-demo');
    await expect(dialog).toContainText('起始提交 · ' + initial);
    const requirement = dialog.getByLabel('需求', { exact: true });
    await requirement.fill('保留这份草稿');
    await button('将当前内容作为资料').click();
    await button('带入').click();
    gitHere('commit', '--allow-empty', '-m', 'updated');
    const current = gitHere('rev-parse', 'HEAD');
    await button('保存草稿').click();
    await expect(dialog.getByRole('alert')).toContainText('当前基准为 feature-demo · ' + current);
    await expect(dialog).toContainText('起始提交 · ' + initial);
    await button('核对基准').click();
    await expect(dialog).toContainText('起始提交 · ' + current);
    await expect(dialog.getByRole('alert')).toHaveCount(0);
    await expect(requirement).toHaveValue('保留这份草稿');
    await expect(button('文件已选作资料')).toBeVisible();
    await ref.scrollIntoViewIfNeeded();
    await dialog.screenshot({ path: test.info().outputPath('workspace-transfer-dark.png'), animations: 'disabled' });
    await ref.fill('main');
    await button('核对基准').click();
    const main = gitHere('rev-parse', 'main');
    await expect(dialog).toContainText('起始提交 · ' + main);
    const submitted = page.waitForResponse(
      (response) => response.url().endsWith('/assistant/task-transfers') && response.request().method() === 'POST',
    );
    await button('保存草稿').click();
    const response = await submitted;
    expect(response.status()).toBe(201);
    expect(await response.json()).toMatchObject({
      requirement: '保留这份草稿',
      git: { baseCommit: main },
      attachments: [{ origin: { path: 'sample.md' } }],
    });
  } finally {
    const removed = await request.delete(`${API_BASE}/assistant/conversations/${id}`, { headers: AUTH });
    expect(removed.ok()).toBe(true);
  }
});
