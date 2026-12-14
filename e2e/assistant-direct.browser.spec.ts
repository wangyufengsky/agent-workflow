import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import { appTool, createProject, newConversation, patchSettings, queueAssistantTurn } from './helpers.ts';

test('普通会话先建议，确认后在命名分支开发，后续修改沿用工作区且不继承交付', async ({
  page,
  request,
  ownConversation,
}) => {
  const project = await createProject(request, null);
  await patchSettings(request, { 'ui.theme': 'codex' });
  const requirement = '把标题改为日结对账';
  await writeFile(join(project.repoPath, '草稿.txt'), '保留');
  await queueAssistantTurn(request, [
    appTool('suggest_development', { requirement, recommendation: 'direct', reason: '只涉及一处标题' }),
    { type: 'text', text: '请确认工作区。' },
  ]);
  await page.goto('/?assistantProjectId=' + project.id);
  const input = page.getByRole('textbox', { name: '告诉助手，或开始任务' });
  const pick = page.waitForEvent('filechooser');
  await input.press('ControlOrMeta+u');
  await (await pick).setFiles({ name: '标题说明.txt', mimeType: 'text/plain', buffer: Buffer.from('日结对账') });
  await expect(page.getByRole('button', { name: '查看 标题说明.txt', exact: true })).toBeVisible();
  await input.fill(requirement);
  await input.press('ControlOrMeta+Enter');
  const feed = page.getByTestId('home-messages');
  const direct = feed.getByRole('button', { name: '直接开发', exact: true });
  await expect(direct).toBeEnabled();
  const sourceId = new URL(page.url()).searchParams.get('conversation');
  await page.reload();
  await direct.click();
  const dialog = page.getByRole('dialog', { name: '确认开发方式' });
  await expect(dialog).toContainText(project.repoPath);
  await expect(dialog.getByLabel('验证通过后')).toHaveValue('local');
  await dialog.getByRole('button', { name: '取消' }).click();
  const workspace = await request.get(API_BASE + '/assistant/development/workspaces?projectId=' + project.id, {
    headers: AUTH,
  });
  expect((await workspace.json()).items).toEqual([]);
  await direct.click();
  await dialog.getByLabel('新建分支').fill('fix/title');
  await dialog.getByLabel('验证通过后').selectOption('mergePush');
  await dialog.getByLabel('合并到分支').fill('release/demo');
  await dialog.screenshot({ path: test.info().outputPath('direct-workspace.png'), animations: 'disabled' });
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
  const creation = page.waitForResponse(
    (r) => r.url().endsWith('/assistant/development/conversations') && r.request().method() === 'POST',
  );
  const message = () =>
    page.waitForRequest(
      (r) =>
        r.method() === 'POST' && r.postDataJSON()?.text !== undefined && r.url().includes('/assistant/conversations/'),
    );
  const first = message();
  await dialog.getByRole('button', { name: '开始开发' }).click();
  const c = await (await creation).json();
  ownConversation(c.id);
  expect(c.workspace.branch).toBe('fix/title');
  expect(c.continuation.sourceConversationId).toBe(sourceId);
  expect((await first).postDataJSON().delivery).toEqual({ mode: 'mergePush', target: 'release/demo' });
  expect((await first).postDataJSON().attachmentIds).toHaveLength(1);
  await expect(feed).toContainText('已修改标题');
  expect(await readFile(join(c.workspace.directory, '标题.txt'), 'utf8')).toBe('日结对账');
  expect(await readFile(join(project.repoPath, '草稿.txt'), 'utf8')).toBe('保留');
  const followup = message();
  await input.fill('再改一下');
  await input.press('ControlOrMeta+Enter');
  const second = await followup;
  expect(second.url()).toContain(c.id);
  expect(second.postDataJSON().delivery).toBeUndefined();
});

test('输入框选择任务带入原稿，取消直接开发保留草稿，仅分析用只读角色', async ({ page, request, ownConversation }) => {
  const project = await createProject(request, null);
  await page.goto('/?assistantProjectId=' + project.id);
  const input = page.getByRole('textbox', { name: '告诉助手，或开始任务' });
  const mode = page.getByLabel('执行方式', { exact: true });
  const text = '核对项目入口';
  await input.fill(text);
  await mode.selectOption('task');
  await input.press('ControlOrMeta+Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('需求', { exact: true })).toHaveValue(text);
  await page.keyboard.press('Escape');
  await mode.selectOption('build');
  await input.press('ControlOrMeta+Enter');
  await dialog.getByRole('button', { name: '取消' }).click();
  await expect(input).toHaveValue(text);
  await mode.selectOption('readonly');
  await input.press('ControlOrMeta+Enter');
  const creation = page.waitForResponse(
    (r) => r.url().endsWith('/assistant/development/conversations') && r.request().method() === 'POST',
  );
  await dialog.getByRole('button', { name: '仅分析' }).click();
  const c = await (await creation).json();
  ownConversation(c.id);
  expect(c.agent.role).toBe('readonly');
  expect(c.workspace.directory).toBe(project.repoPath);
  await expect(page).toHaveURL(new RegExp(c.id));
});

test('侧栏确认在指定项目直接新建分支，不离开业务页', async ({ page, request, ownConversation }) => {
  const project = await createProject(request, null);
  await patchSettings(request, { 'ui.theme': 'dracula' });
  await page.goto('/settings');
  await expect(page.getByRole('main').getByRole('heading', { name: '设置', exact: true })).toBeVisible();
  await page.keyboard.press('ControlOrMeta+j');
  const panel = page.getByRole('complementary', { name: '应用助手' });
  await newConversation(panel);
  const input = panel.getByLabel('发给助手的消息');
  await input.fill('修正说明');
  await panel.getByLabel('执行方式').selectOption('build');
  await input.press('ControlOrMeta+Enter');
  const dialog = page.getByRole('dialog', { name: '确认开发方式' });
  await dialog.getByRole('combobox', { name: '项目', exact: true }).selectOption(project.id);
  await dialog.getByRole('radio', { name: '直接使用当前目录' }).check();
  await dialog.getByLabel('新建分支').fill('fix/docs');
  await dialog.screenshot({ path: test.info().outputPath('direct-sidebar-dark.png'), animations: 'disabled' });
  const response = page.waitForResponse(
    (r) => r.url().endsWith('/assistant/development/conversations') && r.request().method() === 'POST',
  );
  await dialog.getByRole('button', { name: '开始开发' }).click();
  const c = await (await response).json();
  ownConversation(c.id);
  expect(c.workspace).toMatchObject({ directory: project.repoPath, branch: 'fix/docs' });
  await expect(panel.getByTestId('assistant-user-message')).toContainText('修正说明');
  await expect(page).toHaveURL(/\/settings/);
});
