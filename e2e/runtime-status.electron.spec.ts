import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test } from '@playwright/test';
import { createRepo } from './helpers.ts';

test('在详情查看运行环境不改变进程，显式重启本机 OpenCode 时侧栏跟随状态，返回保留草稿', async ({ request }) => {
  const dir = mkdtempSync(join(tmpdir(), 'aw-runtime-status-'));
  const app = await electron.launch({
    args: ['apps/desktop', `--user-data-dir=${join(dir, 'profile')}`],
    env: { ...process.env, OPENCODE_DB: join(dir, 'opencode.db') },
  });
  try {
    const page = await app.firstWindow();
    await expect(page.getByRole('heading', { name: '欢迎使用 Agent Workflow' })).toBeVisible();
    const headers = { Authorization: `Bearer ${await page.evaluate(() => window.aw?.apiToken)}` };
    const origin = new URL(page.url()).origin;
    const api = `${origin}/api/v1`;
    const project = await request.post(`${api}/projects`, { headers, data: { repoPath: createRepo() } });
    expect(project.status()).toBe(201);
    const startedAt = async () => {
      const response = await request.get(`${api}/system/runtime`, { headers });
      await expect(response).toBeOK();
      return (await response.json()).startedAt;
    };
    await page.goto(`${origin}/?assistant=true`);
    const input = page.getByLabel('告诉助手，或开始任务');
    await input.fill('重启前保留此草稿');
    const chip = page.getByTestId('runtime-chip');
    await expect(chip).toHaveText('OpenCode 运行中');
    const before = await startedAt();
    await chip.click();
    const restart = page.getByRole('button', { name: '重启 opencode' });
    await expect(restart).toBeEnabled();
    expect(await startedAt()).toBe(before);
    await restart.click();
    await expect(chip).toHaveText('OpenCode 启动中');
    await expect(chip).toHaveText('OpenCode 运行中');
    expect(await startedAt()).toBeGreaterThan(before);
    await page.keyboard.press('Escape');
    await expect(input).toHaveValue('重启前保留此草稿');
  } finally {
    await app.close();
  }
});
