import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import { createProject } from './helpers.ts';

test('文件定位复用，标签排序与关闭相邻，全屏和窄窗还原', async ({ page, request }, info) => {
  const project = await createProject(request, null);
  const filename = '退款登记和回调通知处理带中文的长文件名.ts';
  await writeFile(join(project.repoPath, filename), 'first\nsecond\nthird\n');
  const created = await request.post(`${API_BASE}/assistant/development/conversations`, {
    headers: AUTH,
    data: { projectId: project.id, kind: 'direct', agentId: 'build' },
  });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/?conversation=${id}`);
    const tablist = page.getByRole('tablist', { name: '工作台标签' });
    const tabs = tablist.getByRole('tab');
    const tab = (name: string) => tablist.getByRole('tab', { name, exact: true });
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const start = page.getByRole('complementary', { name: '新标签页' });
    const search = start.getByRole('searchbox');
    const file = page.getByLabel('文件预览', { exact: true });
    const open = async (name: string) => {
      await button('新标签页').click();
      await start.getByRole('button', { name, exact: true }).click();
    };
    await expect(button('打开工作台')).toBeVisible();
    for (const line of [2, 3]) {
      await button('新标签页').click();
      await search.fill(`${filename}:${line}`);
      await start.getByRole('button', { name: filename, exact: true }).click();
      await expect(file).toHaveValue(/third/);
      await expect.poll(() => file.evaluate((el: HTMLTextAreaElement) => el.selectionStart)).toBe(line === 2 ? 6 : 13);
      await expect(tab(filename)).toHaveCount(1);
    }
    await open('文件');
    await open('工具');
    await open('上下文');
    await expect(tabs).toHaveText([filename, '文件', '工具', '上下文']);
    await tab('上下文').press('Shift+ArrowLeft');
    await expect(tabs).toHaveText([filename, '文件', '上下文', '工具']);
    await tab('上下文').press('ArrowLeft');
    await expect(tab('文件')).toHaveAttribute('aria-selected', 'true');
    await tab('文件').dragTo(tab('上下文'));
    await expect(tabs).toHaveText([filename, '上下文', '文件', '工具']);
    await tab('文件').press('Delete');
    await expect(tab('工具')).toHaveAttribute('aria-selected', 'true');
    await tab('工具').press('Delete');
    await expect(tab('上下文')).toHaveAttribute('aria-selected', 'true');
    await button('新标签页').click();
    await button('新标签页').click();
    await expect(tab('新标签页')).toHaveCount(2);
    await expect.poll(() => tablist.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
    await button('全部标签').click();
    const menu = page.getByRole('menu', { name: '全部标签' });
    await menu.getByRole('menuitem', { name: filename }).click();
    await expect(tab(filename)).toHaveAttribute('aria-selected', 'true');
    await button('全屏').click();
    await button('全部标签').click();
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(button('还原分屏')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(button('全屏')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(tablist).toHaveCount(0);
    await button('打开工作台').click();
    await expect(tab(filename)).toHaveAttribute('aria-selected', 'true');
    for (const width of [1440, 1280, 1024]) {
      await page.setViewportSize({ width, height: 700 });
      await expect(file).toBeVisible();
      const divider = page.getByRole('slider', { name: '调整右栏宽度' });
      await expect(divider).toHaveCount(width === 1024 ? 0 : 1);
      await expect.poll(() => page.locator('body').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath(`tabs-${width}.png`) });
    }
    await page.getByText('引用文件', { exact: true }).click();
    await button('引用选区').click();
    await expect(tablist).toHaveCount(0);
    await expect(page.getByLabel('告诉助手，或开始任务', { exact: true })).toBeFocused();
  } finally {
    expect((await request.delete(`${API_BASE}/assistant/conversations/${id}`, { headers: AUTH })).ok()).toBe(true);
  }
});

test('全部标签菜单支持批量关闭右侧、其他与全部标签', async ({ page, request, ownConversation }) => {
  const project = await createProject(request, null);
  const created = await request.post(`${API_BASE}/assistant/development/conversations`, {
    headers: AUTH,
    data: { projectId: project.id, kind: 'direct', agentId: 'build' },
  });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  ownConversation(id);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/?conversation=${id}`);
  const tablist = page.getByRole('tablist', { name: '工作台标签' });
  const tabs = tablist.getByRole('tab');
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const start = page.getByRole('complementary', { name: '新标签页' });
  const open = async (name: string) => {
    await button('新标签页').click();
    await start.getByRole('button', { name, exact: true }).click();
  };
  await open('文件');
  await open('工具');
  await open('上下文');
  await button('新标签页').click();
  await expect(tabs).toHaveText(['文件', '工具', '上下文', '新标签页']);
  await tablist.getByRole('tab', { name: '工具', exact: true }).click();
  await button('全部标签').click();
  const menu = page.getByRole('menu', { name: '全部标签' });
  await menu.getByRole('menuitem', { name: '关闭右侧标签' }).click();
  await expect(tabs).toHaveText(['文件', '工具']);
  await button('全部标签').click();
  await menu.getByRole('menuitem', { name: '关闭其他标签' }).click();
  await expect(tabs).toHaveText(['工具']);
  await button('全部标签').click();
  await expect(menu.getByRole('menuitem', { name: '关闭其他标签' })).toBeDisabled();
  await expect(menu.getByRole('menuitem', { name: '关闭右侧标签' })).toBeDisabled();
  await menu.getByRole('menuitem', { name: '关闭全部标签' }).click();
  await expect(tablist).toHaveCount(0);
  await expect(page.getByLabel('告诉助手，或开始任务', { exact: true })).toBeFocused();
});

test('同名文件按工作区分开，跨会话恢复原文件、行号和滚动', async ({ page, request }) => {
  const name = 'orders.ts';
  const create = async (title: string) => {
    const project = await createProject(request, null);
    await writeFile(join(project.repoPath, name), Array.from({ length: 180 }, (_, i) => title + ' ' + i).join('\n'));
    const response = await request.post(`${API_BASE}/assistant/development/conversations`, {
      headers: AUTH,
      data: { projectId: project.id, kind: 'direct', agentId: 'build' },
    });
    await expect(response).toBeOK();
    const { id } = await response.json();
    await expect(
      await request.patch(`${API_BASE}/assistant/conversations/${id}`, { headers: AUTH, data: { title } }),
    ).toBeOK();
    return id;
  };
  const first = await create('当日订单');
  const second = await create('往期订单');
  try {
    await page.setViewportSize({ width: 1440, height: 840 });
    await page.goto('/?conversation=' + first);
    const start = page.getByRole('complementary', { name: '新标签页' });
    const open = async (line: number) => {
      await page.getByRole('button', { name: '新标签页', exact: true }).click();
      await start.getByRole('searchbox').fill(name + ':' + line);
      await start.getByRole('button', { name, exact: true }).click();
    };
    const file = page.getByLabel('文件预览', { exact: true });
    const state = () => file.evaluate((el: HTMLTextAreaElement) => [el.scrollTop, el.selectionStart, el.selectionEnd]);
    await open(85);
    await expect(file).toHaveValue(/^当日订单/);
    await file.evaluate((el: HTMLTextAreaElement) => (el.scrollTop = 700));
    const initial = await state();
    expect(initial[0]).toBe(700);
    await page.getByRole('navigation').getByRole('button', { name: '往期订单', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(second));
    await expect(file).toHaveCount(0);
    await open(2);
    await expect(file).toHaveValue(/^往期订单/);
    await page.getByRole('navigation').getByRole('button', { name: '后退' }).click();
    await expect(page).toHaveURL(new RegExp(first));
    await expect(file).toHaveValue(/^当日订单/);
    await expect.poll(state).toEqual(initial);
  } finally {
    for (const id of [first, second])
      await expect(await request.delete(`${API_BASE}/assistant/conversations/${id}`, { headers: AUTH })).toBeOK();
  }
});

test('系统窗口按钮覆盖顶栏时，对话工具完整落在可用宽度内', async ({ page, request, ownConversation }) => {
  const project = await createProject(request, null);
  const created = await request.post(API_BASE + '/assistant/development/conversations', {
    headers: AUTH,
    data: { projectId: project.id, kind: 'direct', agentId: 'build' },
  });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  ownConversation(id);
  // 在浏览器里模拟 Electron 为系统按钮报告的实际可用宽度。
  const controls = 144;
  await page.route('**/*.css', async (route) => {
    const response = await route.fetch();
    const body = (await response.text())
      .replace(/env\(titlebar-area-width[^)]*\)/g, 'calc(100vw - ' + controls + 'px)')
      .replace(/env\(titlebar-area-height[^)]*\)/g, '56px');
    await route.fulfill({ response, body });
  });
  await page.goto('/?conversation=' + id);
  const open = page.getByRole('region', { name: '对话工具' }).getByRole('button', { name: '打开工作台' });
  await expect(open).toBeVisible();
  const region = (el: Element) => getComputedStyle(el).getPropertyValue('-webkit-app-region');
  const toolbar = page.getByRole('region', { name: '对话工具' });
  expect(await toolbar.evaluate(region)).toBe('drag');
  expect(await open.evaluate(region)).toBe('no-drag');
  const right = (el: Element) => window.innerWidth - el.getBoundingClientRect().right;
  expect(await open.evaluate(right)).toBeGreaterThanOrEqual(controls);
  await open.click();
  const close = page.getByRole('complementary').getByRole('button', { name: '收起工作台', exact: true });
  await expect(close).toBeVisible();
  expect(await close.evaluate(right)).toBeGreaterThanOrEqual(controls);
  expect(await close.locator('..').evaluate(region)).toBe('drag');
  expect(await close.evaluate(region)).toBe('no-drag');
  expect(await page.getByRole('tablist', { name: '工作台标签' }).evaluate(region)).toBe('no-drag');
  await close.click();
  await page.goto('/?assistant=true');
  const browser = page.getByRole('main').getByRole('link', { name: '浏览器' });
  await expect(browser).toBeVisible();
  expect(await toolbar.evaluate(region)).toBe('drag');
  expect(await browser.evaluate(region)).toBe('no-drag');
  expect(await browser.evaluate(right)).toBeGreaterThanOrEqual(controls);
});
