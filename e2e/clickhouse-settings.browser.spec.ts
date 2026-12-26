import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { API_BASE, AUTH } from './env.ts';
import { createProject, patchSettings } from './helpers.ts';

test('ClickHouse 在设置页检查当前仓库，重载后保留目录，指定 JAR 后优先检查文件', async ({ page, request }) => {
  const previous = await (await request.get(`${API_BASE}/settings`, { headers: AUTH })).json();
  const jar = 'databases.clickhouseJdbcJar';
  const repo = 'databases.clickhouseMavenRepository';
  const root = process.platform === 'win32' ? 'D:\\Maven\\repository' : '/opt/maven/repository';
  await createProject(request, null);
  try {
    await patchSettings(request, { [jar]: null, [repo]: null, 'ui.theme': 'codex' });
    await page.goto('/settings');
    const section = page.locator('summary').filter({ hasText: /^数据库$/ });
    await section.click();
    const form = page.getByRole('form', { name: 'ClickHouse', exact: true });
    const check = form.getByRole('button', { name: '检查 ClickHouse 驱动' });
    const directory = form.getByLabel('ClickHouse 本地 Maven 仓库');
    const alert = form.getByRole('alert');
    const saved = page.waitForResponse(
      (r) => r.request().method() === 'PATCH' && r.url().endsWith('/settings') && r.ok(),
    );
    await directory.fill(root);
    await check.click();
    await expect(alert).toContainText('找不到 ClickHouse 驱动');
    await expect(alert).toContainText(join(root, 'com/clickhouse/clickhouse-jdbc/0.9.8/clickhouse-jdbc-0.9.8-all.jar'));
    await saved;
    await form.screenshot({ path: 'screenshots/clickhouse/repository-light.png', animations: 'disabled' });
    await patchSettings(request, { 'ui.theme': 'default' });
    await page.reload();
    await section.click();
    await expect(directory).toHaveValue(root);
    const path = join(root, 'driver.jar');
    await form.getByLabel('ClickHouse JDBC JAR').fill(path);
    await check.click();
    await expect(alert).toContainText(path);
    await expect(form).toContainText('已指定 JAR');
    await form.screenshot({ path: 'screenshots/clickhouse/jar-dark.png', animations: 'disabled' });
  } finally {
    await patchSettings(request, { [jar]: previous[jar], [repo]: previous[repo], 'ui.theme': previous['ui.theme'] });
  }
});
