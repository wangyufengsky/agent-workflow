import { ThemeId } from '@aw/shared';
import { expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import { patchSettings, queueAssistantTurn } from './helpers.ts';

test('待办随写入而更新，助手只汇报完成时保留原清单并停止显示执行中', async ({ page, request }, info) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const saved = await (await request.get(`${API_BASE}/settings`, { headers: AUTH })).json();
  const todos = (status: string) => [
    { content: '读取索引', priority: 'medium', status: 'completed' },
    { content: '核对收据', priority: 'high', status },
  ];
  const write = (status: string) => ({
    type: 'tool' as const,
    tool: 'todowrite',
    input: { todos: todos(status) },
    output: JSON.stringify(todos(status)),
  });
  try {
    await patchSettings(request, { 'ui.theme': ThemeId.Codex });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/?assistant=true');
    const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
    const bar = page.getByTestId('pinned-todo-bar');
    const stream = page.getByTestId('home-messages');
    await queueAssistantTurn(request, [
      write('in_progress'),
      { type: 'permission', permission: 'bash', patterns: ['echo verify'] },
      { type: 'text', text: '本次核对已完成。' },
    ]);
    await input.fill('按清单核对收据');
    await input.press('Enter');
    await expect(bar).toContainText('进行中：核对收据');
    await bar.getByRole('button').click();
    await expect(bar.getByLabel('进行中 · 核对收据')).toBeVisible();
    await stream.getByLabel('助手请求权限').getByRole('button', { name: '允许一次', exact: true }).click();
    await expect(stream).toContainText('本次核对已完成。');
    await expect(bar).toContainText('本轮已结束 · 1 项未标记完成');
    await expect(bar).toContainText('1/2');
    await expect(bar.getByLabel('上次标记为进行中 · 核对收据')).toBeVisible();
    await bar.screenshot({ path: info.outputPath('todo-light.png'), animations: 'disabled' });
    await page.reload();
    await expect(bar).toContainText('本轮已结束 · 1 项未标记完成');
    await patchSettings(request, { 'ui.theme': ThemeId.Default });
    await expect(page.locator('html')).toHaveAttribute('data-theme', ThemeId.Default);
    await bar.getByRole('button').click();
    await bar.screenshot({ path: info.outputPath('todo-dark.png'), animations: 'disabled' });
    await page.getByRole('button', { name: '新标签页', exact: true }).click();
    await page
      .getByRole('complementary', { name: '新标签页' })
      .getByRole('button', { name: '上下文', exact: true })
      .click();
    const rail = page.getByRole('complementary', { name: '上下文', exact: true });
    await expect(rail.getByLabel('上次标记为进行中 · 核对收据')).toBeVisible();
    await queueAssistantTurn(request, [
      write('completed'),
      { type: 'permission', permission: 'bash', patterns: ['echo report'] },
      { type: 'text', text: '已更新清单。' },
    ]);
    await input.fill('请同步核对结果');
    await input.press('Enter');
    await expect(bar).toContainText('全部待办已完成（2/2）');
    await expect(bar.getByLabel('已完成 · 核对收据')).toBeVisible();
    await expect(rail.getByLabel('已完成 · 核对收据')).toBeVisible();
    await stream.getByLabel('助手请求权限').getByRole('button', { name: '允许一次', exact: true }).click();
    await expect(stream).toContainText('已更新清单。');
    await expect(stream.getByTestId('assistant-todo-card').first()).toContainText('1/2');
    expect(errors).toEqual([]);
  } finally {
    await patchSettings(request, { 'ui.theme': saved['ui.theme'] });
  }
});
