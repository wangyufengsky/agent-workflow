import { ErrorCode, PermissionMode } from '@aw/shared';
import { expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import { addFromMenu, openWorkspaceTab, queueAssistantTurn } from './helpers.ts';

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

test('T15/T21 宿主 Skill 可局部重查，发送前已移除时保留选择与原稿，用户可移除后继续', async ({
  page,
  request,
  ownConversation,
}) => {
  const created = await request.post(API_BASE + '/assistant/conversations', {
    headers: AUTH,
    data: { title: '核对指南' },
  });
  await expect(created).toBeOK();
  const { id } = await created.json();
  ownConversation(id);
  const source = '**/skills/host?id=' + id;
  await page.route(source, (route) =>
    route.fulfill({
      json: { items: [{ name: 'team-guide', description: '检查说明', source: 'opencode', resources: false }] },
    }),
  );
  await page.route(
    source,
    (route) =>
      route.fulfill({ status: 502, json: { error: { code: ErrorCode.OpencodeRequestFailed, message: 'offline' } } }),
    { times: 1 },
  );
  await page.goto('/?conversation=' + id);
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  const draft = '按团队要求检查工单';
  await input.fill(draft);
  await addFromMenu(page, '添加 Skill');
  const menu = page.getByRole('listbox', { name: '选择 Skill' });
  await expect(menu.getByRole('option', { name: /Word 与 Excel/ })).toBeVisible();
  await expect(page.getByText('未能读取来自 OpenCode 的 Skill')).toBeVisible();
  await page.getByRole('button', { name: '刷新来自 OpenCode 的 Skill' }).click();
  await expect(menu.getByText('来自 OpenCode', { exact: true })).toBeVisible();
  await menu.getByRole('option', { name: /team-guide.*仅正文/ }).click();
  const remove = page.getByRole('button', { name: '移除 team-guide · 来自 OpenCode' });
  await expect(remove).toBeVisible();
  const submit = page.getByRole('button', { name: '发送', exact: true });
  await submit.click();
  await expect(page.getByText('这个 Skill 已不存在，请重新选择。')).toBeVisible();
  await expect(input).toHaveValue(draft);
  await remove.click();
  await queueAssistantTurn(request, [{ type: 'text', text: '已按原问题检查。' }]);
  await submit.click();
  await expect(page.getByTestId('home-messages')).toContainText('已按原问题检查。');
});

test('T13 仅用键盘即可刷新或另存宿主 Skill，不选入本轮或丢掉草稿', async ({ page }) => {
  const name = 'keyboard-guide';
  const source = '---\nname: keyboard-guide\ndescription: 键盘操作指南\n---\n\n保存时核对版本。';
  let queries = 0;
  await page.route('**/skills/host', (route) => {
    ++queries;
    return route.fulfill({
      json: { items: [{ name, description: '说明 ' + queries, source: 'user', resources: false }] },
    });
  });
  await page.route('**/skills/host/preview', (route) =>
    route.fulfill({ json: { name, source, files: [], origin: 'OpenCode · ' + name } }),
  );
  await page.goto('/?assistant=true');
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  const draft = '保留这段文字 /keyboard-guide';
  await input.fill(draft);
  const save = page.getByRole('button', { name: '保存到我的 Skill', exact: true });
  await expect(save).toBeVisible();
  await input.press('Tab');
  await expect(save).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(input).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  const refresh = page.getByRole('button', { name: '刷新来自 OpenCode 的 Skill' });
  await expect(refresh).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('option', { name: /keyboard-guide.*说明 2/ })).toBeVisible();
  await expect(input).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(save).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(save).toBeHidden();
  await expect(input).toBeFocused();
  await expect(input).toHaveValue(draft);
  await input.press('End');
  await expect(save).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(save).toBeFocused();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: '保存到我的 Skill' });
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(input).toBeFocused();
  await expect(input).toHaveValue(draft);
  await expect(page.getByRole('button', { name: /移除 keyboard-guide/ })).toHaveCount(0);
});

test('T16/T18/T19/T21 同名模板与原命令可选，重试保留草稿，失效时不会改走模板', async ({
  page,
  request,
  ownConversation,
}) => {
  const created = await request.post(API_BASE + '/assistant/conversations', {
    headers: AUTH,
    data: { title: '命令预览', modelPreference: { model: 'local/chat', variant: null } },
  });
  await expect(created).toBeOK();
  const { id } = await created.json();
  ownConversation(id);
  const source = '**/assistant/commands?id=' + id;
  const cmd = {
    id: 'host:preview',
    name: 'plugincheck',
    native: true,
    template: '核对 $ARGUMENTS',
    source: 'opencode',
    description: '检查团队发布',
    hints: ['$ARGUMENTS'],
    path: '',
    model: 'team/check',
  };
  const local = { ...cmd, id: 'local', native: false, source: 'user', description: '本机发布', template: '本地正文' };
  await page.route(source, (route) =>
    route.fulfill({
      json: {
        items: [
          cmd,
          local,
          { ...cmd, id: 'host:role', name: 'routed', changesRole: true },
          { ...cmd, id: 'host:missing', name: 'unavailable', modelUnavailable: true },
        ],
        directory: '/workspace/notes',
        failed: [],
      },
    }),
  );
  await page.route(source, (route) => route.fulfill({ json: { items: [local], failed: ['host'] } }), { times: 1 });
  await page.goto('/?conversation=' + id);
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  await input.fill('/plugincheck');
  await expect(page.getByText(/OpenCode 命令加载失败/)).toBeVisible();
  const retry = page.getByRole('button', { name: '重新加载命令' });
  await input.press('Shift+Tab');
  await expect(retry).toBeFocused();
  await retry.press('Enter');
  await expect(input).toHaveValue('/plugincheck');
  await expect(input).toBeFocused();
  const items = page.getByRole('option', { name: /plugincheck/ });
  await expect(items).toHaveCount(2);
  await expect(items.first()).toContainText('检查团队发布');
  await expect(items.last()).toContainText('本地模板');
  await input.press('Enter');
  const dialog = page.getByRole('dialog');
  const original = dialog.getByRole('button', { name: '按原名运行' });
  const template = dialog.getByRole('button', { name: '在当前角色按模板运行' });
  const run = dialog.getByRole('button', { name: '执行命令' });
  await expect(original).toHaveAttribute('aria-pressed', 'true');
  await expect(dialog).toContainText('team/check · 仅本次使用');
  await expect(dialog).toContainText('/workspace/notes');
  await dialog.getByLabel(/命令参数/).fill('@README.md 本周变更');
  await template.click();
  await expect(dialog).toContainText('local/chat');
  await expect(dialog).toContainText('文件引用只作为文字发送');
  await original.click();
  await run.click();
  await expect(dialog).toContainText('命令定义已更改');
  await expect(original).toHaveAttribute('aria-pressed', 'true');
  await expect(dialog.getByLabel(/命令参数/)).toHaveValue('@README.md 本周变更');
  await page.keyboard.press('Escape');
  await expect(input).toHaveValue('/plugincheck');
  for (const [name, reason] of [
    ['routed', '启动子任务'],
    ['unavailable', 'team/check 不可用'],
  ] as const) {
    await input.fill('/' + name);
    await page.getByRole('option', { name: new RegExp(name) }).click();
    await expect(dialog).toContainText(reason);
    await expect(original).toBeDisabled();
    await expect(template).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press('Escape');
    await expect(input).toBeFocused();
  }
  const pasted = '/plugincheck @README.md 本周变更';
  await input.fill(pasted);
  await expect(items).toHaveCount(2);
  await input.press('Enter');
  await expect(original).toHaveAttribute('aria-pressed', 'true');
  await expect(dialog.getByLabel(/命令参数/)).toHaveValue('@README.md 本周变更');
  await page.keyboard.press('Escape');
  await expect(input).toHaveValue(pasted);
  await input.fill('普通文字 /plugincheck');
  await expect(items).toHaveCount(0);
  await input.fill('```\n/plugincheck');
  await expect(items).toHaveCount(0);
});
