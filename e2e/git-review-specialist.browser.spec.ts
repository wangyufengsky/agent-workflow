import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  assistantConversationSchema,
  DevelopmentRole,
  DevelopmentWorkspaceKind,
  GitReviewTarget,
  listGitReviewsOp,
  MCP_APP_CALL,
  MCP_APP_TOOLS,
  PermissionMode,
  ThemeId,
} from '@aw/shared';
import AxeBuilder from '@axe-core/playwright';
import { expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import {
  appTool,
  createProject,
  git,
  patchSettings,
  queueAssistantTurn,
  queueCodeReviewerTurn,
  TASK_RUN_TIMEOUT_MS,
} from './helpers.ts';
import { inspectPage } from './walkthrough.ts';

test('Git 审查先确认，专员跟随实际执行与停止，点击回到原报告卡片', async ({ page, request }, info) => {
  const project = await createProject(request, null);
  await writeFile(join(project.repoPath, 'package.json'), '{}\n');
  const named = await request.patch(`${API_BASE}/projects/${project.id}`, {
    headers: AUTH,
    data: { name: '退款服务' },
  });
  await expect(named).toBeOK();
  const atRequest = git(project.repoPath, 'rev-parse', 'HEAD');
  await queueCodeReviewerTurn(request, project, [{ type: 'hang' }]);
  await queueAssistantTurn(request, [
    appTool(MCP_APP_TOOLS, { action: 'describe', query: 'git-review' }),
    appTool(MCP_APP_CALL, { name: 'gitReviews_list', args: { id: project.id } }),
    appTool(MCP_APP_CALL, {
      name: 'gitReviews_start',
      args: { id: project.id, target: { kind: GitReviewTarget.Worktree, main: true } },
    }),
    { type: 'text', text: '请确认是否审查退款服务的主目录。' },
  ]);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1360, height: 820 });
  await page.goto('/?assistant=true');
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  await input.fill('审查退款服务主目录中的改动。');
  await input.press('ControlOrMeta+Enter');
  const stream = page.getByTestId('home-messages');
  const confirmation = stream.getByTestId('confirmation-card');
  await expect(confirmation).toContainText('等待确认');
  for (const text of ['退款服务', '项目主目录', 'main', '申请时提交', atRequest.slice(0, 12), '启动时的未提交改动'])
    await expect(confirmation).toContainText(text);
  await expect(confirmation.locator('pre')).toHaveCount(0);
  await expect(confirmation.getByRole('button', { name: '确认并总是允许' })).toHaveCount(0);
  const tools = stream.getByTestId('assistant-action').locator('summary');
  await expect(tools.filter({ hasText: '查看工具用法' })).toContainText('Git 审查');
  await expect(tools.filter({ hasText: 'AI 审查记录' })).toHaveCount(1);
  const open = page.getByRole('region', { name: '对话工具' }).getByRole('button', { name: '协作 1', exact: true });
  await expect(open).toHaveCount(0);
  // 同一分支在确认前继续提交，审查只读取启动时仍未提交的文件。
  git(project.repoPath, 'commit', '-qam', 'Update project metadata');
  const atStart = git(project.repoPath, 'rev-parse', 'HEAD');
  await writeFile(join(project.repoPath, 'refund.ts'), 'export const refund = 1;\n');
  await confirmation.getByRole('button', { name: '确认', exact: true }).click();
  await expect(confirmation).toContainText('审查已启动');
  const card = stream.getByTestId('entity-card').filter({ hasText: 'Git 审查' });
  await card.getByRole('button', { name: '审查权限 · 始终询问' }).click();
  for (const theme of [ThemeId.Codex, ThemeId.Default]) {
    await patchSettings(request, { 'ui.theme': theme });
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await expect(page.getByRole('group', { name: '审查权限' })).toBeVisible();
    expect(await inspectPage(page)).toMatchObject({ contrast: [], overflow: [] });
    await page.screenshot({ path: info.outputPath(`review-permissions-${theme}.png`), animations: 'disabled' });
  }
  await page
    .getByRole('group', { name: '审查权限' })
    .getByRole('button', { name: /帮我批准/ })
    .click();
  await expect(card.getByRole('button', { name: '审查权限 · 帮我批准' })).toBeVisible();
  await expect(page.getByRole('button', { name: '对话权限 · 始终询问' })).toBeVisible();
  await open.click({ timeout: TASK_RUN_TIMEOUT_MS });
  const panel = page.getByRole('complementary', { name: '协作' });
  const row = panel.getByRole('button', { name: /Git 评审员.*退款服务.*main/ });
  await expect(row).toContainText('运行中');

  const reviews = await request.get(`${API_BASE}/projects/${project.id}/git/reviews`, { headers: AUTH });
  const [review] = listGitReviewsOp.output.parse(await reviews.json()).items;
  if (!review) throw new Error('Expected the created Git review');
  expect(review.from).toBe(atStart);
  expect(review.permissionMode).toBe(PermissionMode.Assisted);
  expect(review.files.map((file) => file.path)).toEqual(['refund.ts']);
  const stopped = await request.post(`${API_BASE}/git/reviews/${review.id}/stop`, { headers: AUTH, data: {} });
  await expect(stopped).toBeOK();
  await expect(row).toContainText('已停止');
  for (const theme of [ThemeId.Codex, ThemeId.Default]) {
    await patchSettings(request, { 'ui.theme': theme });
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    expect(await inspectPage(page)).toMatchObject({ contrast: [], overflow: [] });
    await page.screenshot({ path: info.outputPath(`review-specialist-${theme}.png`), animations: 'disabled' });
  }
  await row.click();
  await expect(card.getByRole('button', { name: /审查权限/ })).toHaveCount(0);
  await expect(card).toBeInViewport();
  await card.getByRole('button', { name: '打开', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/git/reviews/${review.id}`));
});

test('独立工作区审查确认卡重载后仍指向原位置，取消不会启动审查', async ({ page, request, ownConversation }, info) => {
  const project = await createProject(request, null);
  const branch = 'fix/refund-rounding';
  const response = await request.post(`${API_BASE}/assistant/development/conversations`, {
    headers: AUTH,
    data: {
      projectId: project.id,
      kind: DevelopmentWorkspaceKind.Isolated,
      branch,
      agentId: DevelopmentRole.Build,
      permissionMode: PermissionMode.Ask,
    },
  });
  await expect(response).toBeOK();
  const { id, workspace } = assistantConversationSchema.parse(await response.json());
  ownConversation(id);
  if (!workspace) throw new Error('Missing isolated workspace');
  const head = git(workspace.directory, 'rev-parse', 'HEAD');
  await writeFile(join(workspace.directory, 'refund.ts'), 'export const cents = 10;\n');
  const queued = await request.post(`${API_BASE}/dev/fake-opencode/scripts`, {
    headers: AUTH,
    data: {
      match: { agent: 'aw-development-build', directory: workspace.directory },
      steps: [
        appTool(MCP_APP_CALL, {
          name: 'gitReviews_start',
          args: {
            id: project.id,
            target: { kind: GitReviewTarget.Worktree, workspaceId: workspace.id },
            focus: '金额精度',
          },
        }),
        { type: 'text', text: '请确认本次退款逻辑的审查范围。' },
      ],
    },
  });
  await expect(queued).toBeOK();
  await page.setViewportSize({ width: 1360, height: 900 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(`/?conversation=${id}`);
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  await input.fill('检查这里的退款精度。');
  await input.press('ControlOrMeta+Enter');
  const card = page.getByTestId('confirmation-card');
  await expect(card).toContainText('等待确认');
  for (const theme of [ThemeId.Default, ThemeId.Codex]) {
    await patchSettings(request, { 'ui.theme': theme });
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    for (const text of [
      project.name,
      '金额精度',
      '独立工作区',
      workspace.id.slice(0, 8),
      branch,
      head.slice(0, 12),
      '启动时的未提交改动',
    ])
      await expect(card).toContainText(text);
    await expect(card).not.toContainText(/项目主目录|workspaceId|app_call|__aw/);
    await expect(card.locator('pre')).toHaveCount(0);
    await expect(card.getByRole('button', { name: '确认并总是允许' })).toHaveCount(0);
    await card.scrollIntoViewIfNeeded();
    const result = await new AxeBuilder({ page }).include('[data-testid="confirmation-card"]').analyze();
    expect(result.violations).toEqual([]);
    await card.screenshot({ path: info.outputPath(`git-review-confirm-${theme}.png`), animations: 'disabled' });
  }
  await card.getByRole('button', { name: '取消', exact: true }).click();
  await expect(card).toContainText('已取消');
  await expect(card).not.toContainText('审查已启动');
  const reviews = await request.get(`${API_BASE}/projects/${project.id}/git/reviews`, { headers: AUTH });
  await expect(reviews).toBeOK();
  expect(listGitReviewsOp.output.parse(await reviews.json()).items).toEqual([]);
  await expect(page.getByRole('button', { name: '协作 1', exact: true })).toHaveCount(0);
});
