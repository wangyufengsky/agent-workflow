import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONTEXT_MANAGER_ROLE_KEY, listRolesOp, ThemeId } from '@aw/shared';
import { _electron as electron, expect, test } from '@playwright/test';
import { compactionProvider, credential } from '../packages/server/test/helpers/compaction-provider.ts';
import { createRepo, openWorkspaceTab } from './helpers.ts';

test('桌面显示管理员返回的具体原因，原会话自动恢复，刷新后仍保留诊断', async ({ request }, info) => {
  test.setTimeout(120000);
  const profile = mkdtempSync(join(tmpdir(), 'aw-compact-ui-'));
  const provider = compactionProvider();
  const app = await electron.launch({
    args: ['apps/desktop', `--user-data-dir=${profile}`],
    env: await provider.start(),
  });
  try {
    const page = await app.firstWindow();
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1280, 860));
    await expect(page.getByTestId('check-可用的模型')).toContainText('已就绪', { timeout: 60000 });
    const headers = { Authorization: `Bearer ${await page.evaluate(() => window.aw?.apiToken)}` };
    const origin = new URL(page.url()).origin;
    const api = `${origin}/api/v1`;
    const roles = listRolesOp.output.parse(await (await request.get(`${api}/roles`, { headers })).json());
    const role = roles.items.find((r) => r.key === CONTEXT_MANAGER_ROLE_KEY);
    if (!role) throw new Error('Missing context manager');
    await expect(
      await request.put(`${api}/roles/${role.id}`, { headers, data: { model: 'fixture/manager' } }),
    ).toBeOK();
    await expect(
      await request.patch(`${api}/settings`, {
        headers,
        data: { 'ai.defaultModel': 'fixture/desktop', 'scheduler.maxConcurrentAttempts': 1 },
      }),
    ).toBeOK();
    await page.goto(`${origin}/?assistant=true`);
    const input = page.getByLabel('告诉助手，或开始任务');
    const stream = page.getByTestId('home-messages');
    await input.fill('请核对本章的引用，保留原来的章节编号。');
    await input.press('ControlOrMeta+Enter');
    await expect(stream).toContainText('已记下本章的核对要求。', { timeout: 30000 });
    const meter = page.getByRole('button', { name: '助手用量', exact: true });
    await expect(meter).toHaveAccessibleDescription(/90%/);
    const url = page.url();
    await input.fill('继续核对。');
    await input.press('ControlOrMeta+Enter');
    await expect(stream).toContainText('核对完成，章节编号保持不变。', { timeout: 40000 });
    expect(page.url()).toBe(url);
    await expect(meter).toHaveAccessibleDescription(/10%/);
    await page.reload();
    await expect(meter).toHaveAccessibleDescription(/10%/);
    await expect(stream).toContainText('OpenCode 已在原会话中完成压缩');
    await expect(stream).toContainText('HTTP 401');
    await expect(stream).toContainText('Manager access denied');
    await expect(stream).not.toContainText(credential);
    await expect(stream).not.toContainText('AW context compact unavailable');
    for (const theme of [ThemeId.Codex, ThemeId.Default]) {
      await expect(await request.patch(`${api}/settings`, { headers, data: { 'ui.theme': theme } })).toBeOK();
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await page.screenshot({ path: info.outputPath(`recovery-${theme}.png`), animations: 'disabled' });
    }
    // 脚本提供方的两次普通输入都没有缓存读取。原生摘要不能混进这两份账单。
    await expect(stream.getByText('缓存命中率')).toHaveCount(0);
    await openWorkspaceTab(page, '上下文');
    const rail = page.getByRole('complementary', { name: '上下文', exact: true });
    const cache = rail.locator('details').filter({ hasText: '提示缓存' });
    await cache.locator('summary').click();
    await expect(cache.getByText('0%', { exact: true })).toBeVisible();
    await expect(cache).toContainText('上下文压缩');
    await expect(cache).toContainText('近期 2 次请求');
    await page.screenshot({ path: info.outputPath('prompt-cache-desktop.png'), animations: 'disabled' });
    // 初次安装需要先添加项目才能进入用量页。这里没有任务和问答，只有助手样本。
    await expect(await request.post(`${api}/projects`, { headers, data: { repoPath: createRepo() } })).toBeOK();
    await page.goto(`${origin}/insights`);
    await expect(page.getByText(/助手会话缓存命中率/)).toContainText('0% · 上下文压缩');
    await expect(page.getByText('本周暂无任务与知识问答记录')).toBeVisible();
    await page.getByRole('button', { name: '显示详细信息' }).click();
    await expect(page.getByText('这段时间暂无任务与知识问答记录')).toBeVisible();
    await expect(page.getByText(/助手会话缓存命中率/)).toContainText('0% · 上下文压缩');
  } finally {
    await app.close();
    await provider.close();
  }
});
