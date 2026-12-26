import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { API_BASE, AUTH } from './env.ts';
import { createProject, patchSettings } from './helpers.ts';

// Oracle 表单（24 §2）：服务名必填、默认端口 1521、TLS 不允许 no_verify；不需要真实 Oracle 服务器。
test('Oracle 表单：服务名必填、默认端口 1521、禁用 no_verify', async ({ page, request }) => {
  await createProject(request, null);
  await page.goto('/databases');
  await page.getByRole('button', { name: '添加连接' }).click();
  const dialog = page.getByRole('dialog', { name: '添加数据库连接' });
  await dialog.getByLabel('类型').selectOption({ label: 'Oracle' });
  await expect(dialog.getByLabel('端口')).toHaveValue('1521');
  await expect(dialog.getByLabel('服务名', { exact: true })).toBeVisible();
  await expect(dialog.getByLabel('服务名', { exact: true })).toHaveValue('');
  await dialog.getByLabel('名称').fill('oracle-shop');
  await dialog.getByLabel('用户名').fill('shop');
  await dialog.getByLabel('密码').fill('secret');
  await expect(dialog.getByRole('button', { name: '保存' })).toBeDisabled();
  await dialog.getByLabel('服务名', { exact: true }).fill('FREEPDB1');
  await expect(dialog.getByRole('button', { name: '保存' })).toBeEnabled();
  const tls = dialog.getByLabel('TLS 加密');
  await expect(tls.locator('option', { hasText: '加密但不校验证书' })).toBeDisabled();
  await expect(tls).toHaveValue('off');
  await dialog.getByLabel('类型').selectOption({ label: 'PostgreSQL' });
  await expect(dialog.getByLabel('端口')).toHaveValue('5432');
  await expect(dialog.getByLabel('数据库', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
});

test('Oracle 在设置页检查当前仓库，重载后保留目录，指定 JAR 后优先检查文件', async ({ page, request }) => {
  const previous = await (await request.get(`${API_BASE}/settings`, { headers: AUTH })).json();
  const jar = 'databases.oracleJdbcJar';
  const repo = 'databases.oracleMavenRepository';
  const root = process.platform === 'win32' ? 'D:\\Maven\\repository' : '/opt/maven/repository';
  await createProject(request, null);
  try {
    await patchSettings(request, { [jar]: null, [repo]: null });
    await page.goto('/settings');
    const section = page.locator('summary').filter({ hasText: /^数据库$/ });
    await section.click();
    const form = page.getByRole('form', { name: 'Oracle', exact: true });
    const check = form.getByRole('button', { name: '检查 Oracle 驱动' });
    const directory = form.getByLabel('Oracle 本地 Maven 仓库');
    const alert = form.getByRole('alert');
    const saved = page.waitForResponse(
      (r) => r.request().method() === 'PATCH' && r.url().endsWith('/settings') && r.ok(),
    );
    await directory.fill(root);
    await check.click();
    await expect(alert).toContainText('找不到 Oracle 驱动');
    await expect(alert).toContainText(join(root, 'com/oracle/database/jdbc/ojdbc8/23.26.4.0.0/ojdbc8-23.26.4.0.0.jar'));
    await saved;
    await page.reload();
    await section.click();
    await expect(directory).toHaveValue(root);
    const path = join(root, 'ojdbc8.jar');
    await form.getByLabel('Oracle JDBC JAR（ojdbc8）').fill(path);
    await check.click();
    await expect(alert).toContainText(path);
    await expect(form).toContainText('已指定 JAR');
  } finally {
    await patchSettings(request, { [jar]: previous[jar], [repo]: previous[repo] });
  }
});
