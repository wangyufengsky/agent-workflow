import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test } from '@playwright/test';
import { createRepo } from './helpers.ts';

test('开发工作台切文件、收起与关闭视图时保留两个真实终端，明确关闭只结束一个', async ({ request }) => {
  const dir = mkdtempSync(join(tmpdir(), 'aw-tabs-'));
  const repoPath = createRepo();
  writeFileSync(join(repoPath, 'readme.txt'), 'first line\nsecond line\n');
  writeFileSync(join(repoPath, 'write.cjs'), "require('node:fs').writeFileSync('result.txt',process.argv[2])");
  const app = await electron.launch({
    args: ['apps/desktop', `--user-data-dir=${join(dir, 'profile')}`],
    env: { ...process.env, OPENCODE_DB: join(dir, 'opencode.db') },
  });
  try {
    const page = await app.firstWindow();
    await expect(page.getByRole('heading', { name: '欢迎使用 Agent Workflow' })).toBeVisible();
    const token = await page.evaluate(() => window.aw?.apiToken);
    const headers = { Authorization: `Bearer ${token}` };
    const origin = new URL(page.url()).origin;
    const api = `${origin}/api/v1`;
    const project = await request.post(`${api}/projects`, { headers, data: { repoPath } });
    expect(project.status()).toBe(201);
    const { id: projectId } = await project.json();
    const source = await request.post(`${api}/assistant/conversations`, { headers, data: { projectId } });
    expect(source.status()).toBe(201);
    await page.goto(`${origin}/?conversation=${(await source.json()).id}`);
    await expect(page.getByRole('link', { name: 'OpenCode 运行中', exact: true })).toBeVisible();
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await page.keyboard.press('ControlOrMeta+k');
    const command = page.getByRole('dialog', { name: '命令面板' }).getByRole('combobox');
    await command.fill('终端');
    await command.press('Enter');
    await button('选择开发工作区').click();
    const choose = page.getByRole('dialog', { name: '新建开发对话' });
    await choose.getByRole('radio', { name: '直接使用当前目录' }).check();
    const conversation = page.waitForResponse(
      (r) => r.url().endsWith('/assistant/development/conversations') && r.request().method() === 'POST',
    );
    await choose.getByRole('button', { name: '新建开发对话' }).click();
    expect((await conversation).status()).toBe(201);
    const { id } = await (await conversation).json();
    await expect(page.getByRole('region', { name: '终端', exact: true })).toBeVisible();
    const list = async () => {
      const result = await request.get(`${api}/assistant/conversations/${id}/terminals`, { headers });
      expect(result.status()).toBe(200);
      const { items }: { items: { id: string; running: boolean }[] } = await result.json();
      return items.filter((item) => item.running).map((item) => item.id);
    };
    expect(await list()).toEqual([]);
    await button('关闭标签 终端').click();
    const panel = page.getByRole('complementary', { name: '新标签页' });
    const tab = (name: string) => page.getByRole('tab', { name, exact: true });
    await button('新标签页').click();
    await panel.getByRole('button', { name: '文件', exact: true }).click();
    await button('readme.txt').click();
    await expect(page.getByLabel('文件预览')).toHaveValue(/second line/);
    await button('新标签页').click();
    await panel.getByRole('button', { name: '终端', exact: true }).click();
    expect(await list()).toEqual([]);
    const terminal = page.getByRole('region', { name: '终端', exact: true });
    const add = terminal.getByRole('button', { name: '新建终端' });
    const screen = terminal.locator('.xterm-screen');
    await add.click();
    await screen.click();
    await page.keyboard.type('node write.cjs ');
    const first = await list();
    expect(first).toHaveLength(1);
    await tab('readme.txt').click();
    await expect(page.getByLabel('文件预览')).toHaveValue(/second line/);
    await tab('Shell 1').click();
    await add.click();
    await expect(tab('Shell 2')).toHaveAttribute('aria-selected', 'true');
    await terminal.getByRole('button', { name: '收起终端' }).click();
    const both = await list();
    expect(both).toHaveLength(2);
    await button('打开工作台').click();
    await expect(tab('Shell 2')).toHaveAttribute('aria-selected', 'true');
    await button('关闭标签 Shell 2').click();
    expect(await list()).toEqual(both);
    await expect(tab('Shell 1')).toHaveAttribute('aria-selected', 'true');
    await screen.click();
    await page.keyboard.type('continued');
    await page.keyboard.press('Enter');
    const result = join(repoPath, 'result.txt');
    await expect.poll(() => existsSync(result)).toBe(true);
    expect(readFileSync(result, 'utf8')).toBe('continued');
    await terminal.getByRole('button', { name: '关闭终端' }).click();
    await page.getByRole('dialog').getByRole('button', { name: '确认关闭' }).click();
    // 对话框打开时背景标签也会离开可访问树，先等关闭流程完成后再校验实际移除。
    await expect(page.getByRole('dialog')).toBeHidden();
    await expect(tab('readme.txt')).toHaveAttribute('aria-selected', 'true');
    await expect(tab('Shell 1')).toHaveCount(0);
    expect(await list()).toEqual(both.slice(1));
    await button('新标签页').click();
    await panel.getByRole('button', { name: '终端', exact: true }).click();
    await terminal.getByRole('button', { name: 'Shell 2' }).click();
    await expect(screen).toBeVisible();
    expect(await list()).toEqual(both.slice(1));
  } finally {
    await app.close();
  }
});
