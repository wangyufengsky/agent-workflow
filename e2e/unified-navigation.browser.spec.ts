import { API_PREFIX, OPENCODE_VERSION, RuntimeStatus } from '@aw/shared';
import { expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { createProject } from './helpers.ts';

test.beforeAll(async ({ request }) => {
  await createProject(request, null);
});

test('全局业务入口：更多、原深链接与搜索同样可达，前进后退不丢路径', async ({ page }) => {
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: 'Agent Workflow' });
  for (const [title, path] of [
    ['Git', '/git'],
    ['流程', '/workflows'],
    ['角色', '/roles'],
    ['MCP 工具', '/tools'],
    ['数据库', '/databases'],
    ['组合模板', '/initiative-templates'],
    ['运行环境', '/runtime'],
  ] as const) {
    await nav.getByRole('button', { name: '更多', exact: true }).click();
    const link = nav.getByRole('link', { name: title, exact: true });
    await expect(link).toHaveAttribute('href', path);
    await link.click();
    await expect(page).toHaveURL(path);
    await page.reload();
    await expect(page.getByRole('main').getByRole('heading').first()).toBeVisible();
    await expect(page.getByText(/切换到专业模式|专业模式下可用/)).toHaveCount(0);
  }
  await nav.getByRole('button', { name: '后退', exact: true }).click();
  await expect(page).toHaveURL('/initiative-templates');
  await nav.getByRole('button', { name: '前进', exact: true }).click();
  await expect(page).toHaveURL('/runtime');
  await page.keyboard.press('ControlOrMeta+b');
  await expect(nav).toBeHidden();
  await page.keyboard.press('ControlOrMeta+k');
  const command = page.getByRole('dialog', { name: '命令面板' }).getByRole('combobox');
  await command.fill('角色');
  await command.press('Enter');
  await expect(page).toHaveURL('/roles');
  await page.keyboard.press('ControlOrMeta+n');
  await expect(page).toHaveURL(/\?workflow=/);
  await page.keyboard.press('ControlOrMeta+n');
  await expect(page).toHaveURL(/\?assistant=true/);
  await page.keyboard.press('ControlOrMeta+b');
  await expect(nav).toBeVisible();
  await nav.getByRole('button', { name: /^任务/ }).click();
  await page.getByRole('link', { name: '任务中心', exact: true }).click();
  await expect(page).toHaveURL('/tasks');
  await page.keyboard.press('ControlOrMeta+k');
  await command.fill('开始任务');
  await command.press('Enter');
  await expect(page).toHaveURL(/\?workflow=/);
});

test('窄屏收放侧栏，项目菜单携带实际项目到数据库关联，恢复宽屏后仍可直接使用侧栏', async ({ page, request }) => {
  const project = await createProject(request, null);
  await page.setViewportSize({ width: 1024, height: 700 });
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: 'Agent Workflow' });
  await expect(nav).toBeHidden();
  await page.getByRole('button', { name: '打开侧栏', exact: true }).click();
  await nav.getByRole('button', { name: `项目信息与操作 · ${project.name}`, exact: true }).click();
  await page.getByRole('link', { name: '数据库', exact: true }).click();
  await expect(page).toHaveURL(`/databases?projectId=${project.id}`);
  await expect(nav).toBeHidden();
  await expect(page.getByText(`${project.name} · 关联数据库`, { exact: true })).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(nav).toBeVisible();
  await nav.getByRole('button', { name: '更多', exact: true }).click();
  await nav.getByRole('link', { name: '质量与用量', exact: true }).click();
  await page.getByRole('button', { name: '显示详细信息', exact: true }).click();
  await expect(page).toHaveURL('/insights?details=true');
  await page.getByRole('button', { name: '隐藏详细信息', exact: true }).click();
  await expect(page).toHaveURL('/insights');
});

test('设置按需展开，编辑时 Esc 先退出输入框，返回对话保留草稿和附件入口', async ({ page }) => {
  await page.goto('/?assistant=true');
  const input = page.getByLabel('告诉助手，或开始任务');
  await input.fill('未提交的内容');
  const chooser = page.waitForEvent('filechooser');
  await page.keyboard.press('ControlOrMeta+u');
  await (await chooser).setFiles([]);
  await page.keyboard.press('ControlOrMeta+,');
  await expect(page).toHaveURL('/settings');
  await expect(page.getByRole('group', { name: '主题' })).toBeVisible();
  await expect(page.getByText(/界面模式|专业设置|专业模式/)).toHaveCount(0);
  for (const name of ['模型与执行设置', '助手', '角色助手与桌宠', '网站', '网络', 'GitHub / GitLab 令牌', '数据库']) {
    const content = page.getByRole('region', { name, exact: true });
    await expect(content).toBeHidden();
    await page
      .locator('summary')
      .filter({ hasText: new RegExp(`^${name}$`) })
      .click();
    await expect(content).toBeVisible();
  }
  await page.locator('#clickhouse-jdbc-jar').focus();
  await page.keyboard.press('Escape');
  await expect(page).toHaveURL('/settings');
  await expect(page.locator('#clickhouse-jdbc-jar')).not.toBeFocused();
  await page.keyboard.press('Escape');
  await expect(input).toHaveValue('未提交的内容');
  const nav = page.getByRole('navigation', { name: 'Agent Workflow' });
  await nav.getByRole('link', { name: '设置' }).click();
  await page.getByRole('button', { name: '返回对话' }).click();
  await expect(input).toHaveValue('未提交的内容');
  await nav.getByTestId('runtime-chip').click();
  await expect(page).toHaveURL('/runtime');
  await page.getByRole('link', { name: '查看环境检测' }).click();
  await expect(page).toHaveURL('/environment');
  await page.keyboard.press('Escape');
  await expect(input).toHaveValue('未提交的内容');
});

test('运行状态：六种 runtime 响应去往相应详情，查看不调用启动或重启', async ({ page }) => {
  const changes: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().includes('/system/runtime')) changes.push(r.url());
  });
  for (const [status, text, path] of [
    [RuntimeStatus.Ready, '运行中', '/runtime'],
    [RuntimeStatus.Starting, '启动中', '/runtime'],
    [RuntimeStatus.Stopped, '未启动', '/runtime'],
    [RuntimeStatus.Crashed, '已退出', '/runtime'],
    [RuntimeStatus.NotInstalled, '未安装', '/environment'],
    [RuntimeStatus.VersionMismatch, '版本不符', '/environment'],
  ] as const) {
    const runtime = (url: URL) => url.pathname === `${API_PREFIX}/system/runtime`;
    // 切换页面时旧页面仍可能刷新状态，直接提供该轮数据，避免请求转发跨过导航。
    await page.route(runtime, async (route) => {
      const fields =
        status === RuntimeStatus.Ready ? { url: 'http://127.0.0.1', startedAt: Date.now(), offline: false } : {};
      await route.fulfill({ json: { path: 'opencode', version: OPENCODE_VERSION, ...fields, status } });
    });
    await page.goto('/');
    const chip = page.getByTestId('runtime-chip');
    await expect(chip).toHaveText(`OpenCode ${text}`);
    await chip.click();
    await expect(page).toHaveURL(path);
    await expect(page.getByRole('button', { name: '返回对话' })).toBeVisible();
    await page.unroute(runtime);
  }
  expect(changes).toEqual([]);
});
