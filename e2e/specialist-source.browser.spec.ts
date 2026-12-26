import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { openDevelopmentConversationOp, ThemeId } from '@aw/shared';
import AxeBuilder from '@axe-core/playwright';
import { expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { answer, file, initial, inquiry, outline, subject, updated } from './collaboration-samples.ts';
import { askFromBuild, buildWorkspace } from './development-samples.ts';
import { API_BASE, AUTH } from './env.ts';
import { createProject, git, patchSettings, queueResearchTurn, queueWriterTurn } from './helpers.ts';

test('同一工作区交给知识、设计与文稿，表单、引用与历史记录保持一致', async ({
  page,
  request,
  ownConversation,
}, info) => {
  const project = await createProject(request, null);
  const opened = await request.post(`${API_BASE}/assistant/development/conversations`, {
    headers: AUTH,
    data: {
      projectId: project.id,
      kind: 'isolated',
      branch: 'feature/refund-check',
      agentId: 'build',
      permissionMode: 'ask',
    },
  });
  await expect(opened).toBeOK();
  const { id, workspace } = openDevelopmentConversationOp.output.parse(await opened.json());
  ownConversation(id);
  if (!workspace) throw new Error('Missing workspace');
  const target = { ...project, repoPath: workspace.directory };
  const main = project.repoPath;
  const marker = workspace.id.slice(0, 8);
  const branch = 'feature/refund-check';
  await writeFile(join(main, file), updated);
  await writeFile(join(workspace.directory, file), initial);
  await writeFile(join(workspace.directory, 'go.mod'), 'module example.com/refund\n');
  const head = git(workspace.directory, 'rev-parse', 'HEAD');
  const before = [main, workspace.directory].map((repo) => git(repo, 'status', '--porcelain'));
  const picker = page.getByRole('combobox', { name: '代码来源' });
  await page.setViewportSize({ width: 1440, height: 960 });
  await patchSettings(request, { 'ui.theme': ThemeId.Codex });
  await page.goto(`/?conversation=${id}`);
  await page.getByRole('button', { name: '添加资料与上下文', exact: true }).click();
  await page.getByRole('menuitem', { name: '发起协作' }).click();
  await page.getByRole('dialog', { name: '发起协作' }).getByRole('button', { name: '知识问答', exact: true }).click();
  const form = page.getByRole('dialog', { name: '知识问答', exact: true });
  await expect(picker).toHaveValue(workspace.id);
  await expect(picker.locator('option:checked')).toContainText(branch);
  await form.getByLabel('向项目提问').fill(inquiry);
  for (const theme of [ThemeId.Codex, ThemeId.Dracula]) {
    await patchSettings(request, { 'ui.theme': theme });
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await form.screenshot({ path: info.outputPath(`specialist-source-${theme}.png`), animations: 'disabled' });
    const result = await new AxeBuilder({ page }).include('[data-testid="code-source"]').analyze();
    expect(result.violations).toEqual([]);
  }
  await queueResearchTurn(request, target, [{ type: 'callTool', name: 'submit_answer', args: answer(false) }]);
  await form.getByRole('button', { name: '发送', exact: true }).click();
  const panel = page.getByRole('complementary', { name: '知识问答' });
  await expect(panel).toContainText(marker);
  await expect(panel).toContainText('默认值为 false');
  await panel.getByRole('button', { name: '引用 1' }).click();
  await expect(panel.getByTestId('citation-lines')).toContainText(initial);
  await panel.getByTestId('citation-lines').press('Escape');
  await panel.getByRole('link', { name: '打开完整问答' }).click();
  await page.reload();
  await expect(page.getByTestId('knowledge-turn')).toContainText(branch);
  await expect(page.getByTestId('knowledge-turn')).toContainText(head.slice(0, 12));
  await page.goto(`/designs/new?projectId=${project.id}`);
  await expect(picker).toHaveValue('');
  await picker.selectOption(workspace.id);
  await expect(page.getByText(/^识别的技术栈 .*\bGo\b/)).toBeVisible();
  await page.getByRole('button', { name: '扫描项目并拟定大纲' }).click();
  await expect(page.getByText('代码来自工作区 ' + marker)).toBeVisible();
  await expect(page.getByText(`${branch} @ ${head.slice(0, 8)}`, { exact: true })).toBeVisible();
  await patchSettings(request, { 'ui.theme': ThemeId.Codex });
  await page.goto(`/projects/${project.id}`);
  await page.getByRole('link', { name: '做成 PPT' }).click();
  await picker.selectOption(workspace.id);
  await page.getByLabel('这份 PPT 讲什么').fill(subject);
  await queueWriterTurn(request, target, [{ type: 'callTool', name: 'submit_outline', args: outline }]);
  await page.getByRole('button', { name: /^生成大纲/ }).click();
  await expect(page.getByTestId('outline-page')).toHaveCount(2);
  await expect(page.getByText('代码来自工作区 ' + marker, { exact: false })).toContainText(head.slice(0, 12));
  expect([main, workspace.directory].map((repo) => git(repo, 'status', '--porcelain'))).toEqual(before);
});

test('09 · 保留已释放的隔离目录选择，改选主目录后才发送，独立问答也明确指定主目录', async ({
  page,
  request,
  ownConversation,
}, info) => {
  const project = await createProject(request, null);
  const direct = await buildWorkspace(request, ownConversation, project.id, 'direct');
  const isolated = await buildWorkspace(request, ownConversation, project.id, 'isolated');
  await writeFile(join(project.repoPath, file), updated);
  await page.goto(`/?conversation=${direct.id}`);
  const form = await askFromBuild(page);
  const picker = page.getByRole('combobox', { name: '代码来源' });
  const question = page.getByLabel('向项目提问');
  const send = page.getByRole('button', { name: '发送', exact: true });
  await question.fill(inquiry);
  await picker.selectOption(isolated.workspace.id);
  // 另一窗口释放工作区，原表单保持打开。既不能自动改选，也不能靠关闭重开才发现失效。
  await expect(form.getByRole('button', { name: '发送', exact: true })).toBeEnabled();
  await expect(
    await request.delete(`${API_BASE}/assistant/development/workspaces/${isolated.workspace.id}`, { headers: AUTH }),
  ).toBeOK();
  await expect(picker.locator('option:checked')).toContainText('暂不可用');
  await expect(form.getByRole('button', { name: '发送', exact: true })).toBeDisabled();
  await expect(question).toHaveValue(inquiry);
  await form.getByRole('button', { name: '取消' }).click();
  await askFromBuild(page);
  await expect(picker).toHaveValue(isolated.workspace.id);
  await expect(picker.locator('option:checked')).toContainText('暂不可用');
  await expect(form.getByRole('button', { name: '发送', exact: true })).toBeDisabled();
  await expect(question).toHaveValue(inquiry);
  await expect(form).toContainText('请重新选择');
  await form.screenshot({ path: info.outputPath('source-released.png'), animations: 'disabled' });
  await picker.selectOption('');
  await expect(form.getByRole('button', { name: '发送', exact: true })).toBeEnabled();
  await form.getByRole('button', { name: '取消' }).click();
  await page.goto(`/knowledge?projectId=${project.id}`);
  await expect(picker).toHaveValue('');
  await expect(picker.locator('option:checked')).toContainText('项目主目录 · main');
  await queueResearchTurn(request, project, [{ type: 'callTool', name: 'submit_answer', args: answer(true) }]);
  const sent = page.waitForResponse(
    (r) => r.url() === `${API_BASE}/knowledge/conversations` && r.request().method() === 'POST',
  );
  await question.fill(inquiry);
  await expect(send).toBeEnabled();
  await question.press('Enter');
  const response = await sent;
  expect(response.status()).toBe(201);
  expect(response.request().postDataJSON()).toMatchObject({ main: true, projectId: project.id });
  expect(response.request().postDataJSON().workspaceId).toBeUndefined();
  await page.getByRole('button', { name: '引用 1' }).click();
  await expect(page.getByTestId('citation-lines')).toContainText(updated);
});

test('09 · 列表加载失败和目录失效分开提示，重新核对保留原问句和隔离目录', async ({
  page,
  request,
  ownConversation,
}) => {
  const project = await createProject(request, null);
  const isolated = await buildWorkspace(request, ownConversation, project.id, 'isolated');
  const list = `${API_BASE}/assistant/development/workspaces?*`;
  await page.route(list, (r) => r.fulfill({ status: 503, json: { message: 'temporary unavailable' } }));
  await page.goto(`/?conversation=${isolated.id}`);
  const form = await askFromBuild(page);
  const picker = form.getByRole('combobox', { name: '代码来源' });
  const question = form.getByLabel('向项目提问');
  await question.fill(inquiry);
  await expect(form).toContainText('无法获取工作区列表');
  await expect(picker).toHaveValue(isolated.workspace.id);
  await expect(picker.locator('option:checked')).not.toContainText('暂不可用');
  await expect(form.getByRole('button', { name: '发送', exact: true })).toBeDisabled();
  await page.unroute(list);
  await form.getByRole('button', { name: '重试', exact: true }).click();
  await expect(picker.locator('option:checked')).toContainText(
    git(isolated.workspace.directory, 'branch', '--show-current'),
  );
  await expect(question).toHaveValue(inquiry);
  await expect(form.getByRole('button', { name: '发送', exact: true })).toBeEnabled();
});

test('09 · 问答目标项目已失效时不自动选择其他项目', async ({ page, request }) => {
  const project = await createProject(request, null);
  await page.goto('/knowledge?projectId=00000000-0000-4000-8000-000000000000');
  const select = page.getByRole('combobox', { name: '项目', exact: true });
  await expect(select).toHaveValue('');
  await expect(page.getByRole('combobox', { name: '代码来源' })).toHaveCount(0);
  await page.getByLabel('向项目提问').fill(inquiry);
  await expect(page.getByRole('button', { name: '发送', exact: true })).toBeDisabled();
  await select.selectOption(project.id);
  await expect(page.getByRole('combobox', { name: '代码来源' }).locator('option:checked')).toContainText(
    '项目主目录 · main',
  );
  await expect(page.getByRole('button', { name: '发送', exact: true })).toBeEnabled();
});

test('09 · 改问另一项目时不复用旧工作区，用另一项目主目录的原文回答', async ({ page, request, ownConversation }) => {
  const a = await createProject(request, null);
  const b = await createProject(request, null);
  const isolated = await buildWorkspace(request, ownConversation, a.id, 'isolated');
  await writeFile(join(isolated.workspace.directory, file), initial);
  await writeFile(join(b.repoPath, file), updated);
  await page.goto(`/?conversation=${isolated.id}`);
  const form = await askFromBuild(page);
  const picker = form.getByRole('combobox', { name: '代码来源' });
  await expect(picker).toHaveValue(isolated.workspace.id);
  await form.getByRole('combobox', { name: '项目', exact: true }).selectOption(b.id);
  await expect(picker).toHaveValue('');
  await expect(picker.locator('option:checked')).toContainText('项目主目录 · main');
  await expect(picker.locator('option')).toHaveCount(1);
  await form.getByLabel('向项目提问').fill(inquiry);
  await queueResearchTurn(request, b, [{ type: 'callTool', name: 'submit_answer', args: answer(true) }]);
  const sent = page.waitForResponse(`${API_BASE}/assistant/collaborations/knowledge`);
  await form.getByRole('button', { name: '发送', exact: true }).click();
  const response = await sent;
  expect(response.status()).toBe(201);
  const { source, question } = response.request().postDataJSON();
  expect(source.id).toBe(isolated.id);
  expect(question).toMatchObject({ projectId: b.id, main: true });
  expect(question.workspaceId).toBeUndefined();
  const panel = page.getByRole('complementary', { name: '知识问答' });
  await panel.getByRole('button', { name: '引用 1' }).click();
  await expect(panel.getByTestId('citation-lines')).toContainText(updated);
});
