import { API_PREFIX, DEFAULT_OPENCODE_CONNECTION, OPENCODE_VERSION, OpencodeIssue, RuntimeStatus } from '@aw/shared';
import { expect, test } from '@playwright/test';
import { API_BASE, AUTH } from './env.ts';
import { createProject } from './helpers.ts';

const endpoint = '/system/opencode-connection';
test('设置可以关闭随本机服务启动，运行环境可切回托管，服务密码不回显', async ({ page, request }) => {
  await createProject(request, null);
  const save = async (name: string) => {
    const response = page.waitForResponse((r) => r.url().endsWith(endpoint) && r.request().method() === 'PUT');
    await page.getByRole('button', { name, exact: true }).click();
    const saved = await response;
    expect(saved.ok()).toBe(true);
    return saved.json();
  };
  const follow = page.getByRole('switch', { name: '随本机 OpenCode 自动打开 AW' });
  try {
    await page.goto('/settings');
    await page.locator('summary').filter({ hasText: 'OpenCode 连接' }).click();
    await expect(page.getByRole('button', { name: '优先复用' })).toHaveAttribute('aria-pressed', 'true');
    const password = page.getByLabel('服务密码', { exact: true });
    await expect(password).toHaveValue('');
    await expect(password).toHaveAttribute('placeholder', '需要认证时使用默认密码');
    await page.getByRole('button', { name: '不用默认密码' }).click();
    await expect(password).toHaveAttribute('placeholder', '保存后不使用密码');
    await page.getByRole('button', { name: '保留默认密码' }).click();
    await expect(follow).toBeChecked();
    await follow.click();
    expect(await save('保存设置')).toMatchObject({ autoLaunch: false, allowDefaultPassword: true, hasPassword: false });
    await page.goto('/runtime');
    await expect(follow).not.toBeChecked();
    await page.getByRole('button', { name: '仅复用' }).click();
    await page.getByLabel('本机端口').fill('65536');
    await expect(page.getByRole('button', { name: '保存并连接' })).toBeDisabled();
    await page.getByLabel('本机端口').fill('4100');
    await expect(password).toHaveAttribute('placeholder', '未设密码可留空');
    await expect(page.getByRole('button', { name: '不用默认密码' })).toHaveCount(0);
    await page.getByLabel('用户名', { exact: true }).fill('fixture');
    await password.fill('local-test-only');
    expect(await save('保存并连接')).toEqual({
      port: 4100,
      username: 'fixture',
      mode: 'external',
      autoLaunch: false,
      hasPassword: true,
    });
    await page.reload();
    await expect(password).toHaveValue('');
    await page.getByRole('button', { name: '清除已存密码' }).click();
    expect(await save('保存并连接')).toMatchObject({ hasPassword: false });
    await page.getByRole('button', { name: '由 AW 启动' }).click();
    expect(await save('保存并连接')).toMatchObject({ mode: 'managed' });
    await expect(follow).toHaveCount(0);
  } finally {
    await request.put(API_BASE + endpoint, { headers: AUTH, data: { ...DEFAULT_OPENCODE_CONNECTION, password: null } });
  }
});

test('外部 OpenCode 缺插件时，主页输入框上方支持一键改由 AW 独立启动', async ({ page, request }) => {
  await createProject(request, null);
  const runtimeRoute = (url: URL) => url.pathname === `${API_PREFIX}/system/runtime`;
  await page.route(runtimeRoute, async (route) => {
    await route.fulfill({
      json: {
        path: 'opencode',
        version: OPENCODE_VERSION,
        status: RuntimeStatus.Crashed,
        external: true,
        issue: OpencodeIssue.PluginMissing,
      },
    });
  });
  try {
    await page.goto('/?assistant=true');
    const alert = page.getByRole('alert').filter({ hasText: '改由 AW 独立启动' });
    await expect(alert).toBeVisible();
    await expect(alert.getByRole('link', { name: '连接设置' })).toHaveAttribute('href', '/runtime');
    const requestPromise = page.waitForRequest((r) => r.url().endsWith(endpoint) && r.method() === 'PUT');
    await page.route(API_BASE + endpoint, async (route) => {
      if (route.request().method() === 'PUT') {
        await route.fulfill({
          json: {
            port: DEFAULT_OPENCODE_CONNECTION.port,
            username: DEFAULT_OPENCODE_CONNECTION.username,
            mode: 'managed',
            autoLaunch: DEFAULT_OPENCODE_CONNECTION.autoLaunch,
            hasPassword: false,
          },
        });
        return;
      }
      await route.continue();
    });
    await alert.getByRole('button', { name: '改由 AW 独立启动', exact: true }).click();
    const put = await requestPromise;
    expect(put.postDataJSON()).toMatchObject({ mode: 'managed' });
  } finally {
    await page.unroute(runtimeRoute);
    await page.unroute(API_BASE + endpoint);
  }
});
