import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, type Page } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import { createProject, patchSettings, queueAssistantTurn } from './helpers.ts';
import { inspectPage } from './walkthrough.ts';

async function send(page: Page, message: string) {
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  await input.fill(message);
  await input.press('ControlOrMeta+Enter');
  return page.getByTestId('home-messages');
}

test('未选项目的对话从正文和文件卡片进入同一预览，定位到对话文件树', async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await queueAssistantTurn(request, [
    { type: 'edit', file: '报告.md', content: '# 检查完成' },
    { type: 'text', text: '已生成 `报告.md`，参见 [详情](报告.md)。' },
  ]);
  await page.goto('/?assistant=true');
  const messages = await send(page, '整理报告');
  const file = page.getByLabel('文件预览', { exact: true });
  await expect(messages).toContainText('已生成');
  await messages.getByRole('link', { name: '详情' }).click();
  await expect(file).toHaveValue('# 检查完成');
  await expect(page.getByRole('button', { name: '报告.md', exact: true })).toHaveAttribute('aria-current', 'true');
  await page.getByRole('button', { name: '定位文件', exact: true }).click();
  await expect(page.getByRole('button', { name: '报告.md', exact: true })).toBeFocused();
  await expect(page.getByText('对话文件', { exact: true })).toBeVisible();
  await messages.getByRole('region', { name: '助手生成的文件' }).getByRole('link', { name: '报告.md' }).click();
  await expect(file).toHaveValue('# 检查完成');
  await messages.getByTestId('assistant-action').getByRole('link', { name: '报告.md' }).click();
  await expect(messages.getByTestId('assistant-action')).not.toHaveAttribute('open', '');
  await messages.locator('code').getByRole('link', { name: '报告.md', exact: true }).click();
  await expect(page.getByRole('tab', { name: '报告.md' })).toHaveCount(1);
});

test('提问发出后才生成的文件链接，展开长提问后才可用键盘访问', async ({ page, request }) => {
  const plan = 'https://example.test/plan';
  const file = '要点.md';
  await queueAssistantTurn(request, [
    { type: 'edit', file, content: '# 复核清单' },
    { type: 'text', text: '文件准备完毕。' },
  ]);
  await page.goto('/?assistant=true');
  const messages = await send(page, [plan, '复核清单\n'.repeat(40), file].join('\n'));
  await expect(messages).toContainText('文件准备完毕。');
  const bubble = messages.getByTestId('assistant-user-message');
  const more = bubble.getByRole('button', { name: '显示更多', exact: true });
  await expect(bubble.locator('a', { hasText: file })).toHaveCount(1);
  await more.press('Shift+Tab');
  await expect(bubble.getByRole('link', { name: plan })).toBeFocused();
  await more.press('Enter');
  await bubble.getByRole('button', { name: '收起', exact: true }).press('Shift+Tab');
  const generated = bubble.getByRole('link', { name: file, exact: true });
  await expect(generated).toBeFocused();
  await generated.press('Enter');
  await expect(page.getByLabel('文件预览', { exact: true })).toHaveValue('# 复核清单');
});

test('连续生成的文档可展开、在工作台查看并下载原文，图片按需预览', async ({ page, request }, info) => {
  const files = [
    ['报告.md', '# 汇总'],
    ['说明.txt', '三份样本'],
    ['明细.csv', '名称,数量\n样本,3'],
    ['预览.html', '<h1>本轮结论</h1>'],
  ] as const;
  await queueAssistantTurn(request, [
    ...files.map(([file, content]) => ({ type: 'edit' as const, file, content })),
    {
      type: 'edit',
      file: '图例.svg',
      content: '<svg xmlns="http://www.w3.org/2000/svg" width="60" height="30"><circle cx="15" cy="15" r="10"/></svg>',
    },
    { type: 'text', text: '材料已备好。' },
  ]);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/?assistant=true');
  const messages = await send(page, '整理一组材料');
  await expect(messages).toContainText('材料已备好。');
  const cards = messages.getByRole('region', { name: '助手生成的文件' });
  const toggle = messages.getByRole('button', { name: /本轮生成 5 个文件/ });
  await expect(cards).toHaveCount(2);
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(messages).toContainText(/材料已备好。.*本轮生成 5 个文件/s);
  await toggle.click();
  await expect(cards).toHaveCount(5);
  for (const [name, content] of files) {
    const card = cards.filter({ hasText: name });
    await card.getByRole('button', { name: '在工作台打开' }).click();
    await expect(page.getByLabel('文件预览', { exact: true })).toHaveValue(content);
    const download = page.waitForEvent('download');
    await card.getByRole('button', { name: '下载', exact: true }).click();
    const saved = await download;
    expect(saved.suggestedFilename()).toBe(name);
    expect(await readFile(await saved.path(), 'utf8')).toBe(content);
    if (name !== '报告.md') await page.getByRole('button', { name: `关闭标签 ${name}` }).click();
  }
  await cards.filter({ hasText: '图例.svg' }).getByRole('button', { name: '在工作台打开' }).click();
  const image = page.getByRole('img', { name: '图例.svg' });
  await expect(image).toBeVisible();
  await image.evaluate((element: HTMLImageElement) => element.decode());
  await page.getByRole('tab', { name: '报告.md' }).click();
  await expect(page.getByRole('heading', { name: '汇总', exact: true })).toBeVisible();
  await toggle.click();
  await expect(cards).toHaveCount(2);
  for (const theme of ['default', 'codex']) {
    await patchSettings(request, { 'ui.theme': theme });
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await cards.first().scrollIntoViewIfNeeded();
    const report = await inspectPage(page);
    expect(report.contrast).toEqual([]);
    expect(report.overflow).toEqual([]);
    await page.screenshot({ path: info.outputPath(`outputs-${theme}.png`), animations: 'disabled' });
  }
});

test('再次写入刷新已打开的文件和大小，移除后旧卡片不可操作', async ({ page, request }) => {
  const file = '进度.txt';
  await queueAssistantTurn(request, [{ type: 'edit', file, content: 'draft' }]);
  await page.goto('/?assistant=true');
  const messages = await send(page, '整理进度');
  const cards = messages.getByRole('region', { name: '助手生成的文件' });
  const open = cards.getByRole('button', { name: '在工作台打开' });
  await open.click();
  const preview = page.getByLabel('文件预览', { exact: true });
  await expect(preview).toHaveValue('draft');
  await queueAssistantTurn(request, [
    { type: 'edit', file, content: 'revise' },
    { type: 'edit', file, content: 'published' },
  ]);
  await send(page, '修订进度');
  await expect(cards).toHaveCount(2);
  await expect(cards.last()).toContainText('已更新');
  await expect(cards.last()).toContainText('9 B');
  await expect(preview).toHaveValue('published');
  const id = new URL(page.url()).searchParams.get('conversation');
  const response = await request.get(`${API_BASE}/assistant/conversations/${id}/files`, { headers: AUTH });
  await expect(response).toBeOK();
  const { items } = await response.json();
  expect(items.map((item: { path: string }) => item.path)).toEqual([file]);
  await unlink(items[0].absolutePath);
  await page.reload();
  await expect(cards.getByText('文件已移除')).toHaveCount(2);
  await expect(open.first()).toBeDisabled();
  await expect(cards.last().getByRole('button', { name: '下载' })).toBeDisabled();
  await expect(cards.getByRole('link')).toHaveCount(0);
});

test('普通对话区分对话文件和只读项目目录，同名时按路径选择，展开并标出文件位置', async ({ page, request }, info) => {
  const project = await createProject(request, null);
  await mkdir(join(project.repoPath, 'docs'));
  await writeFile(join(project.repoPath, 'docs', '说明.md'), '# 使用说明\n\n第一步，选择项目。');
  await page.setViewportSize({ width: 1440, height: 900 });
  await queueAssistantTurn(request, [
    { type: 'edit', file: '说明.md', content: '对话副本' },
    { type: 'text', text: '参考 docs/说明.md，另见 `说明.md`。' },
  ]);
  await page.goto('/?assistantProjectId=' + project.id);
  const messages = await send(page, '准备文件');
  await expect(messages).toContainText('参考');
  await page.getByRole('button', { name: '浏览文件', exact: true }).click();
  await expect(page.getByText('对话文件', { exact: true })).toBeVisible();
  await expect(page.getByText('项目文件 · 只读', { exact: true })).toBeVisible();
  await messages.locator('code').getByRole('link', { name: '说明.md', exact: true }).click();
  await page.getByRole('button', { name: 'docs/说明.md', exact: true }).click();
  const file = page.getByLabel('文件预览', { exact: true });
  await expect(file).toHaveValue(/第一步/);
  const pane = page.getByRole('complementary', { name: '文件', exact: true });
  const absolute = join(project.repoPath, 'docs', '说明.md').replaceAll('\\', '/');
  const path = pane.getByTitle(absolute, { exact: true });
  await expect(path).toHaveText('docs/说明.md');
  await path.click();
  await expect(pane.getByText(absolute, { exact: true })).toBeVisible();
  await path.click();
  await expect(pane.getByText(absolute, { exact: true })).toBeHidden();
  await expect(page.getByRole('button', { name: 'docs', exact: true })).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByRole('button', { name: '说明.md', exact: true })).toHaveAttribute('aria-current', 'true');
  await expect(page.getByText('引用文件', { exact: true })).toHaveCount(0);
  await messages.getByRole('link', { name: 'docs/说明.md', exact: true }).click();
  await expect(page.getByRole('tab', { name: '说明.md' })).toHaveCount(1);
  for (const theme of ['default', 'codex']) {
    await patchSettings(request, { 'ui.theme': theme });
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await page.screenshot({ path: info.outputPath('files-' + theme + '.png'), animations: 'disabled' });
  }
});

test('正文、行内代码和带标题的网页链接保留查询参数，排除句末标点和代码块', async ({ page, request }) => {
  const url = 'http://intranet.test:8080/docs?a=1&b=2#start';
  await queueAssistantTurn(request, [
    {
      type: 'text',
      text: '网址：' + url + '。入口 `' + url + '`，还有 [详情](' + url + ')。\n\n```txt\n' + url + '\n```',
    },
  ]);
  await page.goto('/?assistant=true');
  const messages = await send(page, '查阅帮助');
  const links = messages.getByRole('link', { name: url, exact: true });
  await expect(links).toHaveCount(2);
  await expect(links.first()).toHaveAttribute('href', url);
  await expect(messages.getByRole('link', { name: '详情' })).toHaveAttribute('href', url);
});

test('开发对话跳到带空格的工作区路径与指定行，用户消息中的文件名复用同一标签', async ({
  page,
  request,
  ownConversation,
}) => {
  const project = await createProject(request, null);
  await mkdir(join(project.repoPath, 'src'));
  await writeFile(join(project.repoPath, 'src', '中 文.ts'), 'first\nsecond\n');
  const created = await request.post(`${API_BASE}/assistant/development/conversations`, {
    headers: AUTH,
    data: { projectId: project.id, kind: 'direct', agentId: 'plan' },
  });
  await expect(created).toBeOK();
  const { id } = await created.json();
  ownConversation(id);
  await expect(
    await request.post(`${API_BASE}/dev/fake-opencode/scripts`, {
      headers: AUTH,
      data: { match: { directory: project.repoPath }, steps: [{ type: 'text', text: '请看 `src/中 文.ts:2`。' }] },
    }),
  ).toBeOK();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/?conversation=' + id);
  const messages = await send(page, '中 文.ts');
  await messages.getByRole('link', { name: 'src/中 文.ts:2' }).click();
  const preview = page.getByLabel('文件预览', { exact: true });
  await expect(preview).toHaveValue(/second/);
  await expect.poll(() => preview.evaluate((el: HTMLTextAreaElement) => el.selectionStart)).toBe(6);
  await messages.getByTestId('assistant-user-message').getByRole('link', { name: '中 文.ts' }).click();
  await expect(page.getByRole('tab', { name: '中 文.ts', exact: true })).toHaveCount(1);
});
