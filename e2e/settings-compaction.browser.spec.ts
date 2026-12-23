import { expect, test } from '@playwright/test';
import { createProject, patchSettings } from './helpers.ts';

test('管理员单批时限可从零启用并恢复为不限时', async ({ page, request }, info) => {
  await createProject(request, null);
  await page.setViewportSize({ width: 1280, height: 860 });
  const input = page.getByRole('spinbutton', { name: '上下文管理员单批时限（秒）' });
  for (const [theme, before, after] of [
    ['codex', '0', '120'],
    ['default', '120', '0'],
  ] as const) {
    await patchSettings(request, { 'ui.theme': theme });
    await page.goto('/settings');
    await page
      .locator('summary')
      .filter({ hasText: /^模型与执行设置$/ })
      .click();
    await expect(input).toHaveValue(before);
    await input.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await input.fill('-1');
    await input.blur();
    await expect(input).toHaveValue(before);
    await page.screenshot({ path: info.outputPath(`settings-${theme}.png`), animations: 'disabled' });
    await input.fill(after);
    const saved = page.waitForResponse((r) => r.url().endsWith('/settings') && r.request().method() === 'PATCH');
    await input.press('Enter');
    expect((await saved).ok()).toBe(true);
  }
  await page.reload();
  await page
    .locator('summary')
    .filter({ hasText: /^模型与执行设置$/ })
    .click();
  await expect(input).toHaveValue('0');
});
