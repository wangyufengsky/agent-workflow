import { expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import { createProject, patchSettings, queueAssistantTurn } from './helpers.ts';

test('从讨论选取材料，取消不建任务，重复确认回到同一草稿，任务与消息可往返', async ({ page, request }) => {
  await patchSettings(request, { 'ui.theme': 'codex', 'ui.mode': 'simple' });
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
