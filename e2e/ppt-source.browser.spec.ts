import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ThemeId } from '@aw/shared';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { answer, file, holdReply, inquiry, outline, subject, updated } from './collaboration-samples.ts';
import { API_BASE, AUTH } from './env.ts';
import { createProject, MIN_WINDOW, patchSettings, queueResearchTurn, queueWriterTurn } from './helpers.ts';

// 外层路由已取得一次清单。另一窗口刚添加的项目，须等表单刷新时才能在清单中看到。
async function newProject(page: Page, request: APIRequestContext) {
  await createProject(request, null);
  const endpoint = `${API_BASE}/projects`;
  const previous = await request.get(endpoint, { headers: AUTH });
  await expect(previous).toBeOK();
  await page.route(endpoint, (route) => route.fulfill({ response: previous }), { times: 1 });
  return createProject(request, null);
}

test('09 · 独立 PPT 项目刷新期间快捷键不能跳过指定项目，核对后才按主目录生成', async ({ page, request }) => {
  const refresh = Promise.withResolvers<void>();
  await page.route(`${API_BASE}/projects`, async (route) => {
    await refresh.promise;
    await route.continue();
  });
  const project = await newProject(page, request);
  const endpoint = `${API_BASE}/decks`;
  const early: unknown[] = [];
  await page.route(endpoint, (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    early.push(route.request().postDataJSON());
    return route.fulfill({ status: 400, json: { message: 'Premature submission' } });
  });
  const brief = page.getByLabel('这份 PPT 讲什么');
  const generate = page.getByRole('button', { name: /^生成大纲/ });
  try {
    await page.goto(`/ppt/new?projectId=${project.id}`);
    await brief.fill(subject);
    await expect(page.getByRole('option', { name: project.name, exact: true })).toHaveCount(0);
    expect.soft(await generate.isDisabled()).toBe(true);
    await brief.press('ControlOrMeta+Enter');
  } finally {
    refresh.resolve();
  }
  await expect(page.getByRole('combobox', { name: '代码来源' }).locator('option:checked')).toContainText(
    '项目主目录 · main',
  );
  expect(early).toEqual([]);
  await expect(brief).toHaveValue(subject);
  await expect(generate).toBeEnabled();
  await page.unroute(endpoint);
  await queueWriterTurn(request, project, [{ type: 'callTool', name: 'submit_outline', args: outline }]);
  const response = page.waitForResponse((r) => r.url() === endpoint && r.request().method() === 'POST');
  await brief.press('ControlOrMeta+Enter');
  const created = await response;
  expect(created.status()).toBe(201);
  expect(created.request().postDataJSON()).toMatchObject({ projectId: project.id, main: true });
  await expect(page.getByTestId('outline-page')).toHaveCount(2);
});

test('09 · 独立 PPT 失效的项目需显式改选，可保留主题切换到无项目', async ({ page, request }, info) => {
  const project = await createProject(request, null);
  await page.setViewportSize(MIN_WINDOW);
  await page.goto('/ppt/new?projectId=00000000-0000-4000-8000-000000000000');
  const brief = page.getByLabel('这份 PPT 讲什么');
  const projects = page.getByRole('combobox', { name: '项目代码' });
  const generate = page.getByRole('button', { name: /^生成大纲/ });
  await brief.fill(subject);
  await expect(projects.locator('option:checked')).toContainText('原项目不可用');
  await expect(generate).toBeDisabled();
  for (const theme of [ThemeId.Dracula, ThemeId.Codex]) {
    await patchSettings(request, { 'ui.theme': theme });
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await projects.focus();
    await page.screenshot({ path: info.outputPath(`ppt-missing-project-${theme}.png`), animations: 'disabled' });
  }
  await projects.selectOption('');
  await expect(generate).toBeEnabled();
  await expect(page.getByRole('combobox', { name: '代码来源' })).toHaveCount(0);
  await projects.selectOption(project.id);
  await expect(page.getByRole('combobox', { name: '代码来源' }).locator('option:checked')).toContainText(
    '项目主目录 · main',
  );
  await expect(brief).toHaveValue(subject);
  await expect(generate).toBeEnabled();
});

test('09 · 独立 PPT 获取项目失败可重试，重试后保留指定项目', async ({ page, request }) => {
  const endpoint = `${API_BASE}/projects`;
  await page.route(endpoint, (route) => route.fulfill({ status: 503, json: { message: 'temporary unavailable' } }));
  const project = await newProject(page, request);
  await page.goto(`/ppt/new?projectId=${project.id}`);
  const brief = page.getByLabel('这份 PPT 讲什么');
  const generate = page.getByRole('button', { name: /^生成大纲/ });
  await brief.fill(subject);
  const retry = page.getByRole('form').getByRole('button', { name: '重试' });
  await expect(retry).toBeVisible();
  await expect(generate).toBeDisabled();
  await page.unroute(endpoint);
  await retry.press('Enter');
  await expect(page.getByRole('combobox', { name: '项目代码' })).toHaveValue(project.id);
  await expect(brief).toHaveValue(subject);
  await expect(generate).toBeEnabled();
});

test('09 · 独立 PPT 从问答打开，核对资料所属项目期间不能按无项目生成', async ({ page, request }) => {
  const project = await createProject(request, null);
  await writeFile(join(project.repoPath, file), updated);
  await queueResearchTurn(request, project, [{ type: 'callTool', name: 'submit_answer', args: answer(true) }]);
  await page.goto(`/knowledge?projectId=${project.id}`);
  await page.getByLabel('向项目提问').fill(inquiry);
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.getByTestId('knowledge-turn')).toContainText('开关在 refund.cjs 中定义');
  const id = new URL(page.url()).pathname.split('/').at(-1);
  const material = await holdReply(page, `${API_BASE}/knowledge/conversations/${id}`);
  const generate = page.getByRole('button', { name: /^生成大纲/ });
  try {
    await page.goto(`/ppt/new?knowledgeConversationId=${id}`);
    await material.received;
    await page.getByLabel('这份 PPT 讲什么').fill(subject);
    expect(await generate.isDisabled()).toBe(true);
  } finally {
    material.release();
  }
  await expect(page.getByRole('combobox', { name: '项目代码' })).toHaveValue(project.id);
  await expect(generate).toBeEnabled();
});

test('09 · 独立 PPT 关联的任务失效时保留主题，移除资料后可主动继续', async ({ page, request }) => {
  await createProject(request, null);
  await page.goto('/ppt/new?taskId=00000000-0000-4000-8000-000000000000');
  const brief = page.getByLabel('这份 PPT 讲什么');
  const generate = page.getByRole('button', { name: /^生成大纲/ });
  await brief.fill(subject);
  await expect(page.getByRole('form').getByRole('button', { name: '重试' })).toBeVisible();
  await expect(generate).toBeDisabled();
  await page.getByRole('button', { name: '移除 任务结果' }).click();
  await expect(brief).toHaveValue(subject);
  await expect(generate).toBeEnabled();
});
