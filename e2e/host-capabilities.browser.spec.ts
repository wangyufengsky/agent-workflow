import { PermissionMode } from '@aw/shared';
import { expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import { openWorkspaceTab, queueAssistantTurn } from './helpers.ts';

test('T04/T21 普通对话按实际目录查看工具，局部失败可重查，通配审批明确本次参数和记忆范围', async ({
  page,
  request,
  ownConversation,
}) => {
  const created = await request.post(`${API_BASE}/assistant/conversations`, {
    headers: AUTH,
    data: { title: '检查工单', permissionMode: PermissionMode.Ask },
  });
  await expect(created).toBeOK();
  const { id } = await created.json();
  ownConversation(id);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/?conversation=${id}`);
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  await input.fill('查工单');
  // 只有首次工具注册表请求失败，恢复时仍通过真实后端按本对话查询。
  await page.route(
    `**/assistant/external-mcp?id=${id}`,
    async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...(await response.json()), failed: ['tools'] } });
    },
    { times: 1 },
  );
  await openWorkspaceTab(page, '工具');
  const pane = page.getByRole('complementary', { name: '工具', exact: true });
  await expect(pane).toContainText('普通对话使用本对话的产物目录');
  await expect(pane).toContainText('未能读取宿主工具清单');
  await expect(pane).not.toContainText('当前目录未发现插件工具');
  await pane.getByRole('button', { name: '重试', exact: true }).click();
  await expect(pane).toContainText('当前目录未发现插件工具');
  await expect(pane.getByRole('button', { name: '在此对话启用' })).toHaveCount(0);
  await expect(input).toHaveValue('查工单');
  await queueAssistantTurn(request, [
    { type: 'permission', permission: 'tickets_read', patterns: ['*'], input: { ticket: 'AW-123' } },
    { type: 'text', text: '已处理授权答复' },
  ]);
  await page.getByRole('button', { name: '发送', exact: true }).click();
  const card = page.getByTestId('home-messages').getByLabel('助手请求权限');
  await expect(card).toContainText('tickets_read');
  await expect(card).toContainText('AW-123');
  await expect(card).toContainText('该工具的其他参数也会获准');
  await card.getByRole('button', { name: '本对话内允许', exact: true }).click();
  await expect(page.getByTestId('home-messages')).toContainText('已处理授权答复');
});
