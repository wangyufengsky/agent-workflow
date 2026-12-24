import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { openDevelopmentConversationOp, ThemeId } from '@aw/shared';
import AxeBuilder from '@axe-core/playwright';
import { expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { answer, file, initial, inquiry, outline, subject, updated } from './collaboration-samples.ts';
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
