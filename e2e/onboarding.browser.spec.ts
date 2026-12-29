import { basename } from 'node:path';
import { API_PREFIX, environmentSchema } from '@aw/shared';
import { expect, test } from '@playwright/test';
import { API_BASE, AUTH } from './env.ts';
import { createRepo, patchSettings } from './helpers.ts';

test.beforeEach(({ request }) => patchSettings(request, { 'ui.theme': 'codex' }));

test('首次启动：环境检测通过 → 添加项目 → 切换主题无需刷新', async ({ page }) => {
  const repo = createRepo();
  // Seen as on a first run: the specs share one backend, and those before this one may have added projects.
  const projectList = (url: URL) => url.pathname === `${API_PREFIX}/projects`;
  await page.route(projectList, (route) =>
    route.request().method() === 'GET' ? route.fulfill({ json: { items: [] } }) : route.fallback(),
  );

  // 首次访问主页进入引导。没有仓库也能从这里使用助手、Skill、服务器与个人浏览器。
  await page.goto('/');
  await expect(page).toHaveURL(/\/onboarding$/);
  await expect(page.getByTestId('check-Git')).toContainText('已就绪');
  await expect(page.getByTestId('check-opencode')).toContainText('已就绪');

  await page.getByRole('link', { name: '先用助手' }).click();
  await expect(page.getByLabel('告诉助手，或开始任务')).toBeVisible();
  const nav = page.getByRole('navigation', { name: 'Agent Workflow' });
  await nav.getByRole('link', { name: '服务器', exact: true }).click();
  await expect(page).toHaveURL(/\/servers$/);
  await expect(page.getByRole('button', { name: '添加服务器', exact: true }).first()).toBeVisible();
  await nav.getByRole('button', { name: '浏览器', exact: true }).click();
  await expect(page).toHaveURL(/\/browser$/);
  await nav.getByRole('button', { name: '更多', exact: true }).click();
  await page.getByRole('link', { name: '我的 Skill', exact: true }).click();
  await expect(page).toHaveURL(/\/skills$/);
  await page.getByRole('link', { name: '主页', exact: true }).click();
  await expect(page.getByLabel('告诉助手，或开始任务')).toBeVisible();
  await page.goto('/onboarding');
  await page.getByLabel('仓库目录').fill(repo);
  await page.unroute(projectList);
  await page.getByRole('button', { name: '添加项目' }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByLabel('告诉助手，或开始任务')).toBeVisible();

  // With a project, the sidebar's runtime chip opens the checks inside the shell, not the first-run page.
  await page.getByTestId('runtime-chip').click();
  await expect(page).toHaveURL(/\/runtime$/);
  await nav.getByRole('button', { name: '更多', exact: true }).click();
  await nav.getByRole('link', { name: '环境检测', exact: true }).click();
  await expect(page).toHaveURL(/\/environment$/);
  await expect(page.getByTestId('check-Git')).toContainText('已就绪');
  await expect(nav.getByRole('button', { name: '更多', exact: true })).toBeVisible();
  await expect(page.getByLabel('仓库目录')).toHaveCount(0);
  await page.goto('/onboarding');
  await expect(page).toHaveURL(/\/environment$/);

  // The project with inferred check command is listed.
  await nav.getByRole('button', { name: '更多', exact: true }).click();
  await nav.getByRole('link', { name: '项目', exact: true }).click();
  const card = page.getByRole('link').filter({ hasText: basename(repo) });
  await expect(card.getByText('pnpm test').or(card.getByText('npm test'))).toBeVisible();

  // A reload would drop this marker: themes must apply in place.
  await page.evaluate(() => {
    Object.assign(window, { __noReload: true });
  });
  await page.getByRole('navigation').getByRole('link', { name: '设置' }).click();
  const html = page.locator('html');
  for (const [label, id, bg] of [
    ['默认', 'default', '#0f1014'],
    ['Claude Code', 'claude_code', '#f8f6f1'],
    ['Codex', 'codex', '#ffffff'],
    ['DeepSeek', 'deepseek', '#ffffff'],
    ['Dracula', 'dracula', '#282a36'],
  ] as const) {
    await page.getByRole('group', { name: '主题' }).getByRole('button', { name: label }).click();
    await expect(html).toHaveAttribute('data-theme', id);
    expect(await html.evaluate((el) => el.style.getPropertyValue('--bg'))).toBe(bg);
  }

  await expect(page.getByRole('switch', { name: '专业模式' })).toHaveCount(0);
  await nav.getByRole('button', { name: '更多', exact: true }).click();
  await nav.getByRole('link', { name: '流程', exact: true }).click();
  await expect(page).toHaveURL(/\/workflows$/);
  expect(await page.evaluate(() => '__noReload' in window)).toBe(true);
});

test('初次使用只有项目内模型时，可先添加仓库，再选择是否信任项目配置', async ({ page, request }) => {
  // 首次加载和后台刷新共用同一份真实检测结果，保留 Git 检测，只移除全局模型。
  const response = await request.get(`${API_BASE}/system/environment`, { headers: AUTH });
  await expect(response).toBeOK();
  const environment = environmentSchema.parse(await response.json());
  const withoutModels = { ...environment, ready: false, models: { available: [] } };
  await page.route(
    (url) => url.pathname === `${API_PREFIX}/projects`,
    (route) => (route.request().method() === 'GET' ? route.fulfill({ json: { items: [] } }) : route.fallback()),
  );
  await page.route(
    (url) => url.pathname === `${API_PREFIX}/system/environment`,
    (route) => route.fulfill({ json: withoutModels }),
  );
  await page.goto('/onboarding');
  await expect(page.getByTestId('check-Git')).toContainText('已就绪');
  await expect(page.getByText('若模型配置在仓库里，请在新建开发对话时核对并信任项目配置。')).toBeVisible();
  await expect(page.getByLabel('仓库目录')).toBeEnabled();
  await expect(page.getByRole('button', { name: '添加项目' })).toBeEnabled();
});
