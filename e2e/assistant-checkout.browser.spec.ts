import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import { createProject, deferredAppTool, git, patchSettings } from './helpers.ts';

test('独立工作区提交卡展示实际分支与暂存范围，刷新后仅提交此处', async ({ page, request, ownConversation }) => {
  const project = await createProject(request, null);
  const main = project.repoPath;
  git(main, 'config', 'user.name', 'aw-e2e');
  git(main, 'config', 'user.email', 'aw-e2e@example.com');
  const head = git(main, 'rev-parse', 'HEAD');
  const branch = 'fix/refund-rounding';
  const opened = await request.post(`${API_BASE}/assistant/development/conversations`, {
    headers: AUTH,
    data: { projectId: project.id, kind: 'isolated', branch, agentId: 'build', permissionMode: 'ask' },
  });
  await expect(opened).toBeOK();
  const { id, workspace }: { id: string; workspace: { directory: string } } = await opened.json();
  ownConversation(id);
  const root = workspace.directory;
  await writeFile(join(root, 'refund.ts'), '// checked\n');
  await writeFile(join(root, 'refund.test.ts'), '// verified\n');
  git(root, 'add', 'refund.ts', 'refund.test.ts');
  await writeFile(join(main, 'refund.ts'), '// unrelated\n');
  git(main, 'add', 'refund.ts');
  const index = git(main, 'ls-files', '--stage');
  const queued = await request.post(`${API_BASE}/dev/fake-opencode/scripts`, {
    headers: AUTH,
    data: {
      match: { agent: 'aw-development-build', directory: root },
      steps: [
        deferredAppTool('git_createCommit', { message: 'fix: correct refund rounding' }),
        { type: 'text', text: '请确认这两份文件。' },
      ],
    },
  });
  await expect(queued).toBeOK();
  await patchSettings(request, { 'ui.theme': 'codex' });
  await page.setViewportSize({ width: 1366, height: 960 });
  await page.goto(`/?conversation=${id}`);
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  await input.fill('提交这里暂存的两份退款文件。');
  await input.press('ControlOrMeta+Enter');
  const card = page.getByTestId('confirmation-card');
  await expect(card).toContainText('暂存文件（2）');
  for (const theme of ['codex', 'dracula'] as const) {
    await patchSettings(request, { 'ui.theme': theme });
    await page.reload();
    await expect(card).toContainText('独立工作区');
    for (const text of [project.name, branch, head.slice(0, 12), 'refund.ts', 'refund.test.ts'])
      await expect(card).toContainText(text);
    await expect(card.getByRole('button', { name: '确认并总是允许' })).toHaveCount(0);
    await expect(card).not.toContainText('__aw');
    await card.scrollIntoViewIfNeeded();
    const result = await new AxeBuilder({ page }).include('[data-testid="confirmation-card"]').analyze();
    expect(result.violations).toEqual([]);
    await card.screenshot({ path: test.info().outputPath(`git-target-${theme}.png`), animations: 'disabled' });
  }
  await card.getByRole('button', { name: '确认', exact: true }).click();
  await expect(card).toContainText('已执行');
  expect(git(root, 'show', 'HEAD:refund.ts')).toBe('// checked');
  expect(git(root, 'rev-parse', 'HEAD^')).toBe(head);
  expect(git(main, 'rev-parse', 'HEAD')).toBe(head);
  expect(git(main, 'ls-files', '--stage')).toBe(index);
  await patchSettings(request, { 'ui.theme': 'codex' });
});
