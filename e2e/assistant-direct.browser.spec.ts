import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type APIRequestContext, expect, type Locator, type Page } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import { appTool, createProject, newConversation, patchSettings, queueAssistantTurn } from './helpers.ts';

async function send(page: Page, input: Locator, text: string) {
  const response = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/messages'));
  await input.fill(text);
  await input.press('ControlOrMeta+Enter');
  const sent = await response;
  expect(sent.ok()).toBe(true);
  return sent.json();
}

async function build(request: APIRequestContext) {
  const next = await request.post(API_BASE + '/dev/fake-opencode/scripts', {
    headers: AUTH,
    data: {
      match: { agent: 'aw-development-build' },
      steps: [
        { type: 'edit', file: '标题.txt', content: '日结对账' },
        { type: 'text', text: '已修改标题' },
      ],
    },
  });
  expect(next.ok()).toBe(true);
}

test('主输入框自然确认，刷新后在原对话的独立分支开发并保留草稿', async ({ page, request }) => {
  const project = await createProject(request, null);
  await patchSettings(request, { 'ui.theme': 'codex' });
  const requirement = '把标题改为日结对账，分支叫 fix/title';
  await writeFile(join(project.repoPath, '草稿.txt'), '保留');
  await queueAssistantTurn(request, [
    appTool('suggest_development', {
      requirement,
      branch: 'fix/title',
      recommendation: 'direct',
      reason: '只涉及一处标题',
    }),
    { type: 'text', text: '我会在独立工作区新建 fix/title 分支，改好后留在本地。可以开始吗？' },
  ]);
  await page.goto('/?assistantProjectId=' + project.id);
  const input = page.getByRole('textbox', { name: '告诉助手，或开始任务' });
  const pick = page.waitForEvent('filechooser');
  await input.press('ControlOrMeta+u');
  await (await pick).setFiles({ name: '标题说明.txt', mimeType: 'text/plain', buffer: Buffer.from('日结对账') });
  await expect(page.getByRole('button', { name: '查看 标题说明.txt', exact: true })).toBeVisible();
  const source = await send(page, input, requirement);
  const feed = page.getByTestId('home-messages');
  await expect(feed).toContainText('可以开始吗');
  await expect(page.getByLabel('执行方式', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const workspace = await request.get(API_BASE + '/assistant/development/workspaces?projectId=' + project.id, {
    headers: AUTH,
  });
  expect((await workspace.json()).items).toEqual([]);
  await page.reload();
  await expect(feed).toContainText('仅本地修改');
  await page.screenshot({ path: test.info().outputPath('natural.png'), animations: 'disabled' });
  await build(request);
  const c = await send(page, input, '好');
  expect(c.id).toBe(source.id);
  expect(c.workspace).toMatchObject({ kind: 'isolated', branch: 'fix/title' });
  await expect(feed).toContainText('已修改标题');
  const scope = page.getByRole('button', { name: /^当前工作环境/ });
  await expect(scope).toHaveAccessibleName(/独立工作区 .*fix\/title .*可修改/);
  await expect(scope).toContainText('可修改');
  await expect(feed).toContainText(requirement);
  await expect(feed).toContainText('标题说明.txt');
  await expect(page).toHaveURL(new RegExp(source.id));
  expect(await readFile(join(c.workspace.directory, '标题.txt'), 'utf8')).toBe('日结对账');
  expect(await readFile(join(project.repoPath, '草稿.txt'), 'utf8')).toBe('保留');
});

test('侧栏在原业务页指定项目和当前目录的新分支，直接回复确认', async ({ page, request }) => {
  const project = await createProject(request, null);
  await patchSettings(request, { 'ui.theme': 'dracula' });
  await page.goto('/settings');
  await expect(page.getByRole('main').getByRole('heading', { name: '设置', exact: true })).toBeVisible();
  await page.keyboard.press('ControlOrMeta+j');
  const panel = page.getByRole('complementary', { name: '应用助手' });
  await newConversation(panel);
  const input = panel.getByLabel('发给助手的消息');
  const requirement = '在当前目录新建 fix/docs 分支修改标题';
  await queueAssistantTurn(request, [
    appTool('suggest_development', {
      requirement,
      projectId: project.id,
      branch: 'fix/docs',
      workspace: 'direct',
      recommendation: 'direct',
      reason: '只改标题',
    }),
    { type: 'text', text: '在当前目录新建 fix/docs 分支修改标题，改好留在本地，可以吗？' },
  ]);
  const source = await send(page, input, requirement);
  await expect(panel).toContainText('可以吗？');
  await expect(panel).toContainText('仅本地修改');
  await panel.screenshot({ path: test.info().outputPath('natural-sidebar.png'), animations: 'disabled' });
  await build(request);
  const c = await send(page, input, '可以');
  expect(c.id).toBe(source.id);
  expect(c.workspace).toMatchObject({ directory: project.repoPath, branch: 'fix/docs' });
  await expect(panel).toContainText('已修改标题');
  const scope = panel.getByRole('button', { name: /^当前工作环境/ });
  await expect(scope).toContainText('主目录');
  await expect(scope).toContainText('可修改');
  await panel.screenshot({ path: test.info().outputPath('workspace-sidebar.png'), animations: 'disabled' });
  await scope.click();
  const details = page.getByRole('dialog', { name: '当前工作环境' });
  await expect(details).toContainText(project.repoPath);
  await expect(details).toContainText('fix/docs');
  await page.keyboard.press('Escape');
  await expect(scope).toBeFocused();
  await expect(page).toHaveURL(/\/settings/);
});
