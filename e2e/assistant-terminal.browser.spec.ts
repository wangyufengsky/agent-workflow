import { expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import { createProject, queueAssistantTurn } from './helpers.ts';

test('普通对话从更多和命令面板打开终端，取消保留草稿，选定目录后只使用同一个终端', async ({
  page,
  request,
  ownConversation,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const p = await createProject(request, null);
  await queueAssistantTurn(request, [{ type: 'text', text: '首轮回复' }]);
  await page.goto(`/?assistantProjectId=${p.id}`);
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  await input.fill('测试');
  await input.press('ControlOrMeta+Enter');
  await expect(page.getByTestId('home-messages')).toContainText('首轮回复');
  await input.fill('尚未发送的草稿');
  const original = page.url();
  const list = async (url: string) => {
    const id = new URL(url).searchParams.get('conversation');
    const result = await request.get(`${API_BASE}/assistant/conversations/${id}/terminals`, { headers: AUTH });
    await expect(result).toBeOK();
    return (await result.json()).items;
  };
  const nav = page.getByRole('navigation', { name: 'Agent Workflow' });
  await nav.getByRole('button', { name: '更多', exact: true }).click();
  await nav.getByRole('button', { name: '终端', exact: true }).click();
  await expect(page.getByRole('complementary', { name: '终端' })).toBeVisible();
  const choose = page.getByRole('button', { name: '选择开发工作区', exact: true });
  await expect(choose).toBeVisible();
  await choose.click();
  const dialog = page.getByRole('dialog', { name: '新建开发对话' });
  await expect(dialog.getByRole('combobox', { name: '项目' })).toHaveValue(p.id);
  await dialog.getByRole('button', { name: '取消' }).click();
  await expect(input).toHaveValue('尚未发送的草稿');
  await expect(page).toHaveURL(original);
  expect(await list(original)).toEqual([]);
  await page.getByRole('button', { name: '关闭标签 终端' }).click();
  const fromPalette = async () => {
    await page.keyboard.press('ControlOrMeta+k');
    const command = page.getByRole('dialog', { name: '命令面板' }).getByRole('combobox');
    await command.fill('终端');
    await command.press('Enter');
  };
  await fromPalette();
  await choose.click();
  await dialog.getByRole('radio', { name: '直接使用当前目录' }).check();
  const created = page.waitForResponse(
    (r) => r.url().endsWith('/assistant/development/conversations') && r.request().method() === 'POST',
  );
  await dialog.getByRole('button', { name: '新建开发对话' }).click();
  const { id } = await (await created).json();
  ownConversation(id);
  const terminal = page.getByRole('region', { name: '终端', exact: true });
  await expect(terminal).toBeVisible();
  expect(await list(page.url())).toEqual([]);
  await terminal.getByRole('button', { name: '新建终端' }).click();
  await expect(terminal.getByText(p.repoPath, { exact: true })).toBeVisible();
  const first = await list(page.url());
  expect(first).toHaveLength(1);
  await terminal.getByRole('button', { name: '收起终端' }).click();
  await page.route('**/terminals/*/output', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/octet-stream',
      body: 'AW_RECENT_LINE\r\nerror: command failed\r\n',
    }),
  );
  await fromPalette();
  await expect(terminal.locator('.xterm-screen')).toBeVisible();
  expect(await list(page.url())).toEqual(first);
  await expect(terminal.getByRole('button', { name: '引用最近输出' })).toBeEnabled();
  await terminal.getByRole('button', { name: '引用最近输出' }).click();
  const snippet = page.getByRole('dialog', { name: '预览终端片段' });
  await expect(snippet.locator('textarea')).toHaveValue(/AW_RECENT_LINE\nerror: command failed/);
  await snippet.getByRole('button', { name: '添加到草稿' }).click();
  await expect(page.getByRole('button', { name: '查看 终端片段.txt' })).toBeVisible();
  await page.unroute('**/terminals/*/output');
  await terminal.getByRole('button', { name: '关闭终端' }).click();
  await page.getByRole('dialog').getByRole('button', { name: '确认关闭' }).click();
  await expect(page.getByRole('dialog')).toBeHidden();
  await page.goBack();
  await expect(input).toHaveValue('尚未发送的草稿');
});
