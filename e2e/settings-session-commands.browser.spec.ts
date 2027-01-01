import { expect, test } from '@playwright/test';
import { createProject, patchSettings } from './helpers.ts';

test('可保存并清空会话首尾命令', async ({ page, request }) => {
  await createProject(request, null);
  await patchSettings(request, { 'ai.sessionStartCommand': null, 'ai.sessionEndCommand': null });
  await page.goto('/settings');
  await page
    .locator('summary')
    .filter({ hasText: /^模型与执行设置$/ })
    .click();
  const start = page.getByRole('textbox', { name: '会话开始命令' });
  const end = page.getByRole('textbox', { name: '会话结束命令' });
  await expect(start).toHaveValue('');
  await expect(end).toHaveValue('');

  for (const [input, command] of [
    [start, '/report start'],
    [end, '/report complete'],
  ] as const) {
    await input.fill(command);
    const saving = page.waitForResponse((res) => res.url().endsWith('/settings') && res.request().method() === 'PATCH');
    await input.press('Enter');
    expect((await saving).ok()).toBe(true);
  }
  await page.reload();
  await page
    .locator('summary')
    .filter({ hasText: /^模型与执行设置$/ })
    .click();
  await expect(start).toHaveValue('/report start');
  await expect(end).toHaveValue('/report complete');
  for (const input of [start, end]) {
    await input.clear();
    const saving = page.waitForResponse((res) => res.url().endsWith('/settings') && res.request().method() === 'PATCH');
    await input.press('Enter');
    expect((await saving).ok()).toBe(true);
  }
  await page.reload();
  await page.locator('summary').filter({ hasText: '模型与执行设置' }).click();
  await expect(start).toHaveValue('');
  await expect(end).toHaveValue('');
});

test('T20 首尾命令候选说明节点范围和不兼容项，选中后仍然能编辑参数', async ({ page, request }) => {
  await patchSettings(request, { 'ai.sessionStartCommand': null, 'ai.sessionEndCommand': null });
  const item = {
    id: 'host:report',
    name: 'report',
    native: true,
    source: 'opencode',
    path: '',
    template: 'Report $ARGUMENTS',
    hints: ['$ARGUMENTS'],
    description: '生成报告',
  };
  await page.route('**/assistant/commands', (route) =>
    route.fulfill({
      json: {
        items: [
          item,
          { ...item, id: 'host:other', name: 'other', changesRole: true },
          { ...item, id: 'host:script', name: 'script', template: '!`pwd`' },
        ],
        failed: [],
      },
    }),
  );
  await page.goto('/settings');
  await page
    .locator('summary')
    .filter({ hasText: /^模型与执行设置$/ })
    .click();
  await page.getByText('选择 OpenCode 命令', { exact: true }).click();
  await expect(page.getByText(/开发步骤与项目设计节点/)).toBeVisible();
  await expect(page.getByText(/会切换角色或启动子任务/)).toBeVisible();
  await expect(page.getByText(/工作流中没有聊天审批/)).toBeVisible();
  const start = page.getByRole('textbox', { name: '会话开始命令' });
  const end = page.getByRole('textbox', { name: '会话结束命令' });
  await page.getByRole('button', { name: '会话开始时' }).click();
  await expect(start).toHaveValue('/report');
  await start.fill('/report start');
  const save = page.waitForResponse((r) => r.url().endsWith('/settings') && r.request().method() === 'PATCH');
  await start.press('Enter');
  expect((await save).ok()).toBe(true);
  await page.getByRole('button', { name: '成功提交后' }).click();
  await expect(end).toHaveValue('/report');
  await expect(start).toHaveValue('/report start');
  await patchSettings(request, { 'ai.sessionStartCommand': null, 'ai.sessionEndCommand': null });
});
