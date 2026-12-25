import { expect, test } from '@playwright/test';
import { createProject } from './helpers.ts';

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
