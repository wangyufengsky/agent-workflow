import { expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import { box, createProject, patchSettings, queueAssistantTurn } from './helpers.ts';

const LONG = [
  '帮我看看最近 token 用量，按项目、流程、角色和模型拆开对比',
  '把最近一次知识问答做成 PPT，面向产品经理，十页以内',
  '能帮我新建一个流程吗：先方案设计，再详细设计，最后补单元测试',
];

test('普通对话长标题不挤压管理菜单，键盘仍可打开每条会话', async ({ page, request }) => {
  await patchSettings(request, { 'ui.theme': 'default' });
  // The shell's pages need a project; without one they lead to onboarding.
  await createProject(request, null);
  const created: string[] = [];
  for (const text of LONG) {
    const res = await request.post(`${API_BASE}/assistant/conversations`, { headers: AUTH, data: {} });
    expect(res.ok()).toBe(true);
    const { id } = (await res.json()) as { id: string };
    created.push(id);
    await queueAssistantTurn(request, [{ type: 'text', text: '好的。' }]);
    const sent = await request.post(`${API_BASE}/assistant/conversations/${id}/messages`, {
      headers: AUTH,
      data: { text, context: { page: 'home', params: {} } },
    });
    expect(sent.ok()).toBe(true);
  }
  try {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/');
    const rail = page.getByRole('complementary', { name: '项目与会话' });
    for (const [index, title] of LONG.entries()) {
      const row = rail.getByRole('button', { name: title, exact: true });
      const menu = rail.getByRole('button', { name: '管理对话 · ' + title, exact: true });
      await row.focus();
      await page.keyboard.press('Tab');
      await expect(menu).toBeFocused();
      const area = await box(row);
      const control = await box(menu);
      expect(area.bottom - area.top).toBeLessThan(48);
      expect(area.right).toBeLessThanOrEqual(control.left + 1);
      expect(control.right).toBeLessThanOrEqual((await box(rail)).right + 1);
      await menu.press('Enter');
      await expect(rail.locator(':popover-open').getByRole('button', { name: '归档对话', exact: true })).toBeVisible();
      await page.keyboard.press('Escape');
      await row.press('Enter');
      await expect(page).toHaveURL(new RegExp('conversation=' + created[index]));
      await expect(page.getByTestId('home-messages')).toContainText(title);
    }
  } finally {
    for (const id of created) await request.delete(`${API_BASE}/assistant/conversations/${id}`, { headers: AUTH });
  }
});
