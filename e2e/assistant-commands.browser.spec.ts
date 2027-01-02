import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import { createProject, queueAssistantTurn } from './helpers.ts';

test('斜线命令按来源选择，终端不自动发言，确认脚本后才在项目执行', async ({ page, request }) => {
  const project = await createProject(request, null);
  async function queue(text: string) {
    const result = await request.post(API_BASE + '/dev/fake-opencode/scripts', {
      headers: AUTH,
      data: { match: { agent: 'aw-development-build', directory: project.repoPath }, steps: [{ type: 'text', text }] },
    });
    expect(result.ok()).toBe(true);
  }
  const root = join(project.repoPath, '.opencode', 'commands');
  await mkdir(root, { recursive: true });
  await writeFile(
    join(root, 'terminal.md'),
    '---\ndescription: 项目自定义检查\n---\n检查 $1 !`printf verified > reviewed.txt`',
  );
  const trusted = await request.put(API_BASE + '/assistant/development/trust', {
    headers: AUTH,
    data: { projectId: project.id, trusted: true },
  });
  expect(trusted.ok()).toBe(true);
  const created = await request.post(API_BASE + '/assistant/development/conversations', {
    headers: AUTH,
    data: { projectId: project.id, kind: 'direct', agentId: 'build', permissionMode: 'ask' },
  });
  expect(created.ok()).toBe(true);
  const { id }: { id: string } = await created.json();
  // 直达对话时让路由先于会话列表就绪，复现列表返回时新对话输入框被替换的顺序。
  const release = Promise.withResolvers<void>();
  await page.route(`${API_BASE}/assistant/conversations`, async (route) => {
    await release.promise;
    await route.continue();
  });
  try {
    await page.goto('/?conversation=' + id);
    const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
    const messages = page.getByTestId('home-messages');
    const terminal = page.getByRole('region', { name: '终端', exact: true });
    await expect(page.getByRole('main').getByRole('status')).toHaveText('正在加载…');
    await expect(input).toHaveCount(0);
    release.resolve();
    await input.fill('/trmnl');
    await expect(input).toHaveValue('/trmnl');
    const action = page.getByRole('option', { name: /打开终端/ });
    const custom = page.getByRole('option', { name: /项目自定义检查/ });
    await expect(action).toBeVisible();
    await expect(custom).toBeVisible();
    await input.press('Enter');
    await expect(terminal).toBeVisible();
    await expect(input).toHaveValue('');
    await terminal.getByRole('button', { name: '新建终端' }).click();
    await expect(terminal.getByText('启动目录', { exact: true })).toBeVisible();
    await expect(terminal.getByText(project.repoPath, { exact: true })).toBeVisible();
    await expect(terminal.locator('.xterm-screen')).toBeVisible();
    await terminal.getByRole('button', { name: '重命名终端' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('终端名称').fill('本地检查');
    await dialog.getByRole('button', { name: '保存' }).click();
    await expect(page.getByRole('tab', { name: '本地检查', exact: true })).toBeVisible();
    await terminal.getByRole('button', { name: '命令', exact: true }).click();
    await dialog.getByLabel('输入或粘贴命令').fill('pwd');
    await dialog.getByRole('button', { name: '交给助手' }).click();
    await expect(input).toHaveValue(/pwd/);
    await terminal.getByRole('button', { name: '收起终端' }).click();
    await input.fill('/terminal');
    await expect(custom).toBeVisible();
    await input.press('ArrowDown');
    await expect(custom).toHaveAttribute('aria-selected', 'true');
    await input.press('Enter');
    await dialog.getByLabel(/命令参数/).fill('package.json');
    await expect(dialog).toContainText('检查 package.json');
    await page.keyboard.press('Escape');
    await expect(input).toHaveValue('/terminal');
    await expect(readFile(join(project.repoPath, 'reviewed.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    const upload = Promise.withResolvers<void>();
    await page.route(API_BASE + '/attachments', async (route) => {
      await upload.promise;
      await route.continue();
    });
    const picker = page.waitForEvent('filechooser');
    await input.press('ControlOrMeta+u');
    await (await picker).setFiles({ name: '清单.txt', mimeType: 'text/plain', buffer: Buffer.from('检查项目') });
    try {
      await expect(page.getByText('上传中…')).toBeVisible();
      await input.fill('/trm');
      await custom.click();
      await expect(dialog.getByRole('button', { name: '允许脚本并执行' })).toBeDisabled();
    } finally {
      upload.resolve();
    }
    await expect(dialog.getByRole('button', { name: '允许脚本并执行' })).toBeEnabled();
    await dialog.getByLabel(/命令参数/).fill('README.md');
    await queue('已执行项目检查。');
    await dialog.getByRole('button', { name: '允许脚本并执行' }).click();
    await expect(messages).toContainText('已执行项目检查。');
    await expect(messages.getByRole('button', { name: '查看 清单.txt' })).toBeVisible();
    expect(await readFile(join(project.repoPath, 'reviewed.txt'), 'utf8')).toBe('verified');
    await input.fill('/terminal');
    await action.click();
    await expect(page.getByRole('tab', { name: '本地检查', exact: true })).toBeVisible();
    await terminal.getByRole('button', { name: '关闭终端' }).click();
    await dialog.getByRole('button', { name: '确认关闭' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole('tab', { name: '本地检查', exact: true })).toHaveCount(0);
    await input.fill('/terminal');
    await action.click();
    await expect(terminal.getByText(/在当前工作区打开交互终端/)).toBeVisible();
    await expect(page.getByRole('tab', { name: '本地检查', exact: true })).toHaveCount(0);
    const body = '路径 /usr/local/bin 和代码\n```\n/terminal';
    await input.fill(body);
    await expect(input).toHaveValue(body);
    await expect(custom).toHaveCount(0);
    await queue('已收到普通文本。');
    await input.press('ControlOrMeta+Enter');
    await expect(messages).toContainText('已收到普通文本。');
    await expect(messages).toContainText(body);
  } finally {
    release.resolve();
    const removed = await request.delete(API_BASE + '/assistant/conversations/' + id, { headers: AUTH });
    expect(removed.ok()).toBe(true);
  }
});

test('直达已删除会话时，列表失败可重试，确认删除后只能主动新建对话', async ({ page, request }) => {
  const url = `${API_BASE}/assistant/conversations`;
  const created = await request.post(url, { headers: AUTH, data: {} });
  expect(created.ok()).toBe(true);
  const { id }: { id: string } = await created.json();
  expect((await request.delete(`${url}/${id}`, { headers: AUTH })).ok()).toBe(true);

  // 模拟事件流离线，避免首次 resync 在点击前替用户刷新列表。这里验证手动重试。
  await page.route(`${API_BASE}/events?*`, (route) => route.fulfill({ status: 204 }));
  await page.route(url, (route) => route.abort('failed'));
  await page.goto(`/?conversation=${id}`);
  const main = page.getByRole('main');
  const input = main.getByLabel('告诉助手，或开始任务', { exact: true });
  const retry = main.getByRole('button', { name: '重试' });
  await expect(retry).toBeVisible();
  await expect(input).toHaveCount(0);
  await page.unroute(url);
  await retry.click();
  await expect(main.getByRole('alert')).toContainText('这个助手对话不存在，可能已被删除。');
  await expect(input).toHaveCount(0);
  await main.getByRole('link', { name: '新对话' }).click();
  await expect(page).toHaveURL('/?assistant=true');
  await input.fill('明确新建的草稿');
  await expect(input).toHaveValue('明确新建的草稿');
});

test('已信任项目草稿态可见本地命令，Mod+Enter 直发兼容命令，Plan 下可一键切换到 Build', async ({ page, request }) => {
  const project = await createProject(request, null);
  const root = join(project.repoPath, '.opencode', 'commands');
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'quickcmd.md'), '---\ndescription: 快速摘要\n---\n总结 $ARGUMENTS');
  await writeFile(join(root, 'scriptcmd.md'), '---\ndescription: 带脚本命令\n---\n检查 !`printf ok`');
  const trusted = await request.put(`${API_BASE}/assistant/development/trust`, {
    headers: AUTH,
    data: { projectId: project.id, trusted: true },
  });
  expect(trusted.ok()).toBe(true);

  await queueAssistantTurn(request, [{ type: 'text', text: '已收到快速命令' }]);
  await page.goto(`/?assistant=true&assistantProjectId=${project.id}`);
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  await input.fill('/quickcmd README.md');
  await expect(page.getByRole('option', { name: /快速摘要/ })).toBeVisible();
  await input.press('ControlOrMeta+Enter');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByTestId('home-messages')).toContainText('已收到快速命令');
  await expect(input).toHaveValue('');

  const created = await request.post(`${API_BASE}/assistant/development/conversations`, {
    headers: AUTH,
    data: { projectId: project.id, kind: 'direct', agentId: 'plan', permissionMode: 'ask' },
  });
  expect(created.ok()).toBe(true);
  const { id }: { id: string } = await created.json();
  try {
    await page.goto(`/?conversation=${id}`);
    await input.fill('/scriptcmd');
    await expect(page.getByRole('option', { name: /带脚本命令/ })).toBeVisible();
    await input.press('Enter');
    const dialog = page.getByRole('dialog', { name: '执行 /scriptcmd' });
    await expect(dialog.getByText(/Build 角色/)).toBeVisible();
    await expect(dialog.getByRole('button', { name: '允许脚本并执行' })).toBeDisabled();
    await dialog.getByRole('button', { name: '切换到 Build' }).click();
    await expect(dialog.getByRole('button', { name: '允许脚本并执行' })).toBeEnabled();
  } finally {
    await request.delete(`${API_BASE}/assistant/conversations/${id}`, { headers: AUTH });
  }
});
