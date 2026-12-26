import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { assistantConversationSchema, ErrorCode } from '@aw/shared';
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
  const proposal = feed.getByRole('region', { name: '开发工作区方案' });
  await expect(proposal).toContainText(project.name);
  await expect(proposal).toContainText('独立工作区');
  await expect(proposal.getByText('fix/title', { exact: true })).toBeVisible();
  await expect(proposal).toContainText('仅本地修改');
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

test('自然确认等待同仓库的另一工作区创建时能停止，原聊天可以继续且没有新分支', async ({
  page,
  request,
  ownConversation,
}) => {
  const project = await createProject(request, null);
  const requirement = '修改日结标题';
  const branch = 'fix/waiting-for-lock';
  await queueAssistantTurn(request, [
    appTool('suggest_development', { requirement, branch, recommendation: 'direct', reason: '只改标题' }),
    { type: 'text', text: '用独立分支修改日结标题，可以开始吗？' },
  ]);
  await page.goto(`/?assistantProjectId=${project.id}`);
  const input = page.getByRole('textbox', { name: '告诉助手，或开始任务' });
  const source = assistantConversationSchema.parse(await send(page, input, requirement));
  const feed = page.getByTestId('home-messages');
  await expect(feed).toContainText('可以开始吗');
  const stop = page.getByRole('button', { name: '停止', exact: true });
  await expect(stop).toHaveCount(0);

  // 让另一会话的真实 Git 检出暂时持有仓库锁。只阻挡首个 hook，错误创建第二棵树时也能收尾。
  const started = Promise.withResolvers<void>();
  let held: ServerResponse | undefined;
  const gate = createServer((_, res) => {
    if (held) res.end();
    else {
      held = res;
      started.resolve();
    }
  });
  gate.listen(0, '127.0.0.1');
  const base = `${API_BASE}/assistant/development`;
  try {
    await once(gate, 'listening');
    const address = gate.address();
    if (!address || typeof address === 'string') throw new Error('Missing checkout listener');
    await writeFile(
      join(project.repoPath, '.git', 'hooks', 'post-checkout'),
      `#!/usr/bin/env node\nrequire('node:http').get('http://127.0.0.1:${address.port}', r => r.resume());\n`,
      { mode: 0o755 },
    );
    const other = request
      .post(`${base}/conversations`, {
        headers: AUTH,
        data: { projectId: project.id, kind: 'isolated', agentId: 'build', branch: 'fix/other' },
      })
      .then(async (res) => {
        expect(res.status()).toBe(201);
        const conversation = assistantConversationSchema.parse(await res.json());
        ownConversation(conversation.id);
        if (!conversation.workspace) throw new Error('Missing independent workspace');
        return conversation.workspace;
      });
    try {
      const early = await Promise.race([started.promise, other]);
      expect(early).toBeUndefined();
      const url = `${API_BASE}/assistant/conversations/${source.id}`;
      await input.fill('好的，开始吧！');
      await input.press('ControlOrMeta+Enter');
      await expect(stop).toBeEnabled();
      const confirmation = page.waitForResponse(
        (r) => r.url() === `${url}/messages` && r.request().method() === 'POST',
      );
      const stopping = page.waitForRequest((r) => r.url() === `${url}/abort` && r.method() === 'POST');
      await stop.click();
      const abort = await stopping;
      await expect(stop).toBeDisabled();
      held?.end();
      expect((await abort.response())?.ok()).toBe(true);
      const canceled = await confirmation;
      expect(canceled.status()).toBe(409);
      expect((await canceled.json()).error.code).toBe(ErrorCode.AssistantBusy);
      await expect(stop).toHaveCount(0);
      await expect(input).toHaveValue('好的，开始吧！');
      await expect(page.getByText('准备已停止，消息未发出。')).toBeVisible();
      const branches = execFileSync('git', ['branch', '--list', '--format=%(refname:short)'], {
        cwd: project.repoPath,
        encoding: 'utf8',
      });
      expect(branches.trim().split('\n').sort()).toEqual(['fix/other', 'main']);
      await queueAssistantTurn(request, [{ type: 'text', text: '继续讨论标题' }]);
      const chat = assistantConversationSchema.parse(await send(page, input, '先讨论，不要改'));
      expect(chat.id).toBe(source.id);
      expect(chat.workspace).toEqual(source.workspace);
      await expect(feed).toContainText('继续讨论标题');
    } finally {
      if (held && !held.writableEnded) held.end();
      const workspace = await other;
      expect((await request.delete(`${base}/workspaces/${workspace.id}`, { headers: AUTH })).ok()).toBe(true);
    }
  } finally {
    gate.close();
  }
});
