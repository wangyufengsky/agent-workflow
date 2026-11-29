import { type APIRequestContext, expect, type Locator, type Page } from '@playwright/test';
import { API_BASE, AUTH } from './env.ts';
import { queueAssistantTurn } from './helpers.ts';

/** 走真实页面和侧栏，以接口返回的会话 ID 验证再次交接的归属。 */
export async function sourceRoundtrip(page: Page, request: APIRequestContext, entry: Locator, back: RegExp) {
  const reply = '已经读到所选的来源。';
  await queueAssistantTurn(request, [{ type: 'text', text: reply }]);
  const opened = page.waitForResponse((r) => r.url().endsWith('/assistant/source-handoff'));
  await entry.getByRole('button', { name: '交给助手', exact: true }).click();
  const { id } = await (await opened).json();
  const panel = page.getByRole('complementary', { name: '应用助手' }),
    box = panel.getByLabel('发给助手的消息');
  try {
    await expect(panel).toContainText(reply);
    await box.fill('保留这段未发送的文字');
    await page
      .getByRole('navigation', { name: 'Agent Workflow' })
      .getByRole('link', { name: '设置', exact: true })
      .click();
    await panel.getByRole('button', { name: back }).click();
    await expect(entry).toBeInViewport();
    const again = page.waitForResponse((r) => r.url().endsWith('/assistant/source-handoff'));
    await entry.getByRole('button', { name: '继续和助手聊' }).click();
    expect((await (await again).json()).id).toBe(id);
    await expect(box).toHaveValue('保留这段未发送的文字');
    await expect(panel.getByText(reply, { exact: true })).toHaveCount(1);
    await panel.getByRole('button', { name: '收起助手' }).click();
  } finally {
    await request.delete(API_BASE + '/assistant/conversations/' + id, { headers: AUTH });
  }
}
