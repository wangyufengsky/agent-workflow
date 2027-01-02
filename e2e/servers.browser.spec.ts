import { expect, test } from '@playwright/test';
import { API_BASE, AUTH } from './env.ts';
import { createProject } from './helpers.ts';

test('命令面板与左栏共用服务器页，配置可独立于对话增删，项目和环境筛选不隐式建连', async ({ page, request }) => {
  const project = await createProject(request, null);
  await page.setViewportSize({ width: 1024, height: 700 });
  await page.goto('/');
  await expect(page.getByLabel('告诉助手，或开始任务', { exact: true })).toBeVisible();
  await page.keyboard.press('ControlOrMeta+k');
  const command = page.getByRole('dialog', { name: '命令面板' }).getByRole('combobox');
  await command.fill('服务器');
  await command.press('Enter');
  await expect(page).toHaveURL(/\/servers/);
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const form = page.getByRole('dialog');
  const input = (name: string) => form.getByLabel(name, { exact: true });
  const ids: string[] = [];
  try {
    for (const name of ['联调', '预发']) {
      await button('添加服务器').click();
      await input('名称').fill(name);
      await input('环境').fill(name === '联调' ? 'SIT' : 'UAT');
      await input('账号').fill('aw');
      await input('主机地址').fill('lesson.invalid');
      if (name === '联调') await input(project.name).check();
      const pending = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/ssh/servers'));
      await button('保存配置').click();
      const saved = await (await pending).json();
      ids.push(saved.id);
      expect(saved).toMatchObject({ hasCredential: false, connectionId: null, conversations: 0, transfers: 0 });
      await expect(form).toHaveCount(0);
    }
    const filters = (name: string) => page.getByRole('combobox', { name, exact: true });
    await filters('关联项目').selectOption(project.id);
    await expect(page.getByRole('button', { name: /UAT/ })).toHaveCount(0);
    await filters('环境').selectOption('UAT');
    await expect(page.getByText('没有符合条件的服务器')).toBeVisible();
    await button('清除筛选').click();
    await expect(page.getByRole('button', { name: /UAT/ })).toBeVisible();
    await button('编辑').click();
    await input('环境说明').fill('发布前检查');
    await button('保存配置').click();
    await expect(page.getByText('发布前检查')).toBeVisible();
    await button('删除服务器').click();
    await form.getByRole('button', { name: '删除服务器' }).click();
    await expect(page.getByRole('button', { name: /UAT/ })).toHaveCount(0);
    ids.pop();
  } finally {
    for (const id of ids) await request.delete(`${API_BASE}/ssh/servers/${id}`, { headers: AUTH });
  }
});

test('服务器页支持从 SSH 配置导入并配置跳板机', async ({ page, request }) => {
  await page.route(`${API_BASE}/ssh/config-candidates`, (route) =>
    route.fulfill({
      json: {
        configPath: '/home/dev/.ssh/config',
        exists: true,
        items: [
          {
            alias: 'jump-box',
            host: 'jump.example.com',
            port: 22,
            username: 'ops',
            authKind: 'password',
            keyPath: '',
            proxyJump: null,
            alreadySaved: false,
            unsupportedReason: null,
          },
          {
            alias: 'internal-app',
            host: '10.1.0.5',
            port: 22,
            username: 'app',
            authKind: 'password',
            keyPath: '',
            proxyJump: 'jump-box',
            alreadySaved: false,
            unsupportedReason: null,
          },
        ],
      },
    }),
  );
  await page.route(`${API_BASE}/ssh/config-import`, (route) =>
    route.fulfill({
      status: 201,
      json: { items: [] },
    }),
  );
  await page.goto('/servers');
  await page.getByRole('button', { name: '从 SSH 配置导入', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '从本机 SSH 配置导入' });
  await dialog.getByLabel(/internal-app/).check();
  await expect(dialog.getByRole('checkbox', { name: /^jump-box/ })).toBeChecked();
  await expect(dialog.getByRole('button', { name: '导入所选（2）' })).toBeEnabled();
  await dialog.getByRole('button', { name: '导入所选（2）' }).click();
  await expect(dialog).toHaveCount(0);
  // 顺便核对手动添加对话框中的跳板机选项存在。
  await page.getByRole('button', { name: '添加服务器', exact: true }).click();
  await expect(page.getByRole('dialog').getByLabel('跳板机')).toBeVisible();
  await page.unroute(`${API_BASE}/ssh/config-candidates`);
  await page.unroute(`${API_BASE}/ssh/config-import`);
  expect(request).toBeDefined();
});
