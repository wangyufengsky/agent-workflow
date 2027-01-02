import {
  API_PREFIX,
  OPENCODE_VERSION,
  RuntimeStatus,
  ThemeId,
  workbenchNoteSchema,
  workbenchReportSchema,
  workbenchTodoSchema,
} from '@aw/shared';
import { type APIRequestContext, expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { holdReply } from './collaboration-samples.ts';
import { API_BASE, AUTH } from './env.ts';
import { createProject, MIN_WINDOW, patchSettings } from './helpers.ts';

test.beforeAll(async ({ request }) => {
  await createProject(request, null);
});

test('全局业务入口：更多、原深链接与搜索同样可达，前进后退不丢路径', async ({ page }) => {
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: 'Agent Workflow' });
  for (const [title, path] of [
    ['Git', '/git'],
    ['流程', '/workflows'],
    ['角色', '/roles'],
    ['MCP 工具', '/tools'],
    ['数据库', '/databases'],
    ['组合模板', '/initiative-templates'],
    ['运行环境', '/runtime'],
  ] as const) {
    await nav.getByRole('button', { name: '更多', exact: true }).click();
    const link = nav.getByRole('link', { name: title, exact: true });
    await expect(link).toHaveAttribute('href', path);
    await link.click();
    await expect(page).toHaveURL(path);
    await page.reload();
    await expect(page.getByRole('main').getByRole('heading').first()).toBeVisible();
    await expect(page.getByText(/切换到专业模式|专业模式下可用/)).toHaveCount(0);
  }
  await nav.getByRole('button', { name: '后退', exact: true }).click();
  await expect(page).toHaveURL('/initiative-templates');
  await nav.getByRole('button', { name: '前进', exact: true }).click();
  await expect(page).toHaveURL('/runtime');
  await page.keyboard.press('ControlOrMeta+b');
  await expect(nav).toBeHidden();
  await page.keyboard.press('ControlOrMeta+k');
  const command = page.getByRole('dialog', { name: '命令面板' }).getByRole('combobox');
  await command.fill('角色');
  await command.press('Enter');
  await expect(page).toHaveURL('/roles');
  await page.keyboard.press('ControlOrMeta+n');
  await expect(page).toHaveURL(/\?workflow=/);
  await page.keyboard.press('ControlOrMeta+n');
  await expect(page).toHaveURL(/\?assistant=true/);
  await page.keyboard.press('ControlOrMeta+b');
  await expect(nav).toBeVisible();
  await nav.getByRole('button', { name: /^任务/ }).click();
  await page.getByRole('link', { name: '任务中心', exact: true }).click();
  await expect(page).toHaveURL('/tasks');
  await page.keyboard.press('ControlOrMeta+k');
  await command.fill('开始任务');
  await command.press('Enter');
  await expect(page).toHaveURL(/\?workflow=/);
});

test('窄屏收放侧栏，项目菜单携带实际项目到数据库关联，恢复宽屏后仍可直接使用侧栏', async ({ page, request }) => {
  const project = await createProject(request, null);
  await page.setViewportSize({ width: 1024, height: 700 });
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: 'Agent Workflow' });
  await expect(nav).toBeHidden();
  await page.getByRole('button', { name: '打开侧栏', exact: true }).click();
  await nav.getByRole('button', { name: `项目信息与操作 · ${project.name}`, exact: true }).click();
  await page.getByRole('link', { name: '数据库', exact: true }).click();
  await expect(page).toHaveURL(`/databases?projectId=${project.id}`);
  await expect(nav).toBeHidden();
  await expect(page.getByText(`${project.name} · 关联数据库`, { exact: true })).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(nav).toBeVisible();
  await nav.getByRole('button', { name: '更多', exact: true }).click();
  for (const group of ['项目与代码', '编排与自动化', '文稿与洞察', '能力与环境']) {
    await expect(nav.getByText(group, { exact: true })).toBeVisible();
  }
  const filter = nav.getByRole('searchbox', { name: '筛选更多功能' });
  await filter.fill('定时');
  await expect(nav.getByRole('link', { name: '定时任务', exact: true })).toBeVisible();
  await expect(nav.getByRole('link', { name: '数据库', exact: true })).toHaveCount(0);
  await filter.fill('');
  await expect(nav.getByRole('link', { name: '数据库', exact: true })).toBeVisible();
  await nav.getByRole('link', { name: '质量与用量', exact: true }).click();
  await page.getByRole('button', { name: '显示详细信息', exact: true }).click();
  await expect(page).toHaveURL('/insights?details=true');
  await page.getByRole('button', { name: '隐藏详细信息', exact: true }).click();
  await expect(page).toHaveURL('/insights');
});

test('设置按需展开，编辑时 Esc 先退出输入框，返回对话保留草稿和附件入口', async ({ page }) => {
  await page.goto('/?assistant=true');
  const input = page.getByLabel('告诉助手，或开始任务');
  await input.fill('未提交的内容');
  const chooser = page.waitForEvent('filechooser');
  await page.keyboard.press('ControlOrMeta+u');
  await (await chooser).setFiles([]);
  await page.keyboard.press('ControlOrMeta+,');
  await expect(page).toHaveURL('/settings');
  await expect(page.getByRole('group', { name: '主题' })).toBeVisible();
  await expect(page.getByText(/界面模式|专业设置|专业模式/)).toHaveCount(0);
  for (const name of ['模型与执行设置', '助手', '角色助手与桌宠', '网站', '网络', 'GitHub / GitLab 令牌', '数据库']) {
    const content = page.getByRole('region', { name, exact: true });
    await expect(content).toBeHidden();
    await page
      .locator('summary')
      .filter({ hasText: new RegExp(`^${name}$`) })
      .click();
    await expect(content).toBeVisible();
  }
  await page.locator('#clickhouse-jdbc-jar').focus();
  await page.keyboard.press('Escape');
  await expect(page).toHaveURL('/settings');
  await expect(page.locator('#clickhouse-jdbc-jar')).not.toBeFocused();
  await page.keyboard.press('Escape');
  await expect(input).toHaveValue('未提交的内容');
  const nav = page.getByRole('navigation', { name: 'Agent Workflow' });
  await nav.getByRole('link', { name: '设置' }).click();
  await page.getByRole('button', { name: '返回对话' }).click();
  await expect(input).toHaveValue('未提交的内容');
  await nav.getByTestId('runtime-chip').click();
  await expect(page).toHaveURL('/runtime');
  await page.getByRole('link', { name: '查看环境检测' }).click();
  await expect(page).toHaveURL('/environment');
  await page.keyboard.press('Escape');
  await expect(input).toHaveValue('未提交的内容');
});

test('运行状态：六种 runtime 响应去往相应详情，查看不调用启动或重启', async ({ page }) => {
  const changes: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().includes('/system/runtime')) changes.push(r.url());
  });
  for (const [status, text, path] of [
    [RuntimeStatus.Ready, '运行中', '/runtime'],
    [RuntimeStatus.Starting, '启动中', '/runtime'],
    [RuntimeStatus.Stopped, '未启动', '/runtime'],
    [RuntimeStatus.Crashed, '已退出', '/runtime'],
    [RuntimeStatus.NotInstalled, '未安装', '/environment'],
    [RuntimeStatus.VersionMismatch, '版本不符', '/environment'],
  ] as const) {
    const runtime = (url: URL) => url.pathname === `${API_PREFIX}/system/runtime`;
    // 切换页面时旧页面仍可能刷新状态，直接提供该轮数据，避免请求转发跨过导航。
    await page.route(runtime, async (route) => {
      const fields =
        status === RuntimeStatus.Ready ? { url: 'http://127.0.0.1', startedAt: Date.now(), offline: false } : {};
      await route.fulfill({ json: { path: 'opencode', version: OPENCODE_VERSION, ...fields, status } });
    });
    await page.goto('/');
    const chip = page.getByTestId('runtime-chip');
    await expect(chip).toHaveText(`OpenCode ${text}`);
    await chip.click();
    await expect(page).toHaveURL(path);
    await expect(page.getByRole('button', { name: '返回对话' })).toBeVisible();
    await page.unroute(runtime);
  }
  expect(changes).toEqual([]);
});

const wb = API_BASE + '/workbench';
async function record(request: APIRequestContext, path: string, data: Record<string, unknown>) {
  const response = await request.post(wb + path, { headers: AUTH, data });
  await expect(response).toBeOK();
  return response.json();
}

test('5A · 工作台搜索逐条打开工作志与周报，后退仍可选择同词的其他记录', async ({ page, request }, info) => {
  await patchSettings(request, { 'ui.theme': ThemeId.Codex });
  await page.setViewportSize(MIN_WINDOW);
  const from = '2033-10-17';
  const next = '2033-10-18';
  const keyword = '票据核验P61';
  await record(request, '/journals/' + from + '/append', { content: keyword + ' 初版追溯' });
  await record(request, '/journals/' + next + '/append', { content: keyword + ' 最终确认' });
  const weekly = workbenchReportSchema.parse(
    await record(request, '/reports/draft', {
      kind: 'weekly',
      periodStart: from,
      periodEnd: '2033-10-23',
      title: keyword + ' 周进展',
      content: '按渠道核对数据 P61',
    }),
  );
  const daily = workbenchReportSchema.parse(
    await record(request, '/reports/draft', {
      kind: 'daily',
      periodStart: next,
      periodEnd: next,
      title: keyword + ' 当日结果',
      content: '当日抽样 P61',
    }),
  );
  try {
    await page.goto('/workbench');
    await page.getByRole('button', { name: '笔记', exact: true }).click();
    const query = page.getByPlaceholder('搜索全部');
    await query.fill(keyword);
    const hit = page.getByRole('button', { name: /票据核验P61 周进展/ });
    await expect(hit).toBeInViewport();
    await expect(page.getByRole('button', { name: /票据核验P61 当日结果/ })).toBeVisible();
    await page.screenshot({ path: info.outputPath('workbench-results.png'), animations: 'disabled' });
    await hit.press('Enter');
    await expect(page.getByRole('button', { name: /票据核验P61 周进展/ })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByText(weekly.content, { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /票据核验P61 周进展/ })).toBeFocused();
    await expect(page.getByText(daily.content, { exact: true })).toHaveCount(0);
    await page.goBack();
    await expect(query).toHaveValue(keyword);
    await page.getByRole('button', { name: /2033-10-17 工作志/ }).click();
    const journal = page.getByPlaceholder('随手记下今天的进展');
    await expect(journal).toHaveValue(/初版追溯/);
    await expect(journal).toBeFocused();
    await page.goBack();
    await expect(query).toHaveValue(keyword);
    await page.getByRole('button', { name: /2033-10-18 工作志/ }).click();
    await expect(journal).toHaveValue(/最终确认/);
    await page.goBack();
    await expect(query).toHaveValue(keyword);
    await hit.click();
    await expect(page.getByText(weekly.content, { exact: true })).toBeVisible();
    await page.goBack();
    await expect(query).toHaveValue(keyword);
    await expect(await request.delete(wb + '/reports/' + weekly.id, { headers: AUTH })).toBeOK();
    await page.goForward();
    await expect(page.getByRole('alert')).toContainText('这份报告不存在或已删除');
    await expect(page.getByRole('button', { name: '复制发群' })).toHaveCount(0);
    await expect(page.getByText(daily.content, { exact: true })).toHaveCount(0);
    await page.goBack();
    await expect(query).toHaveValue(keyword);
  } finally {
    await request.delete(wb + '/reports/' + weekly.id, { headers: AUTH });
    await expect(await request.delete(wb + '/reports/' + daily.id, { headers: AUTH })).toBeOK();
  }
});

test('5A · 全局搜索打开指定待办，前进时再次按 ID 找顺延日期，删除后不选同名记录', async ({ page, request }, info) => {
  await patchSettings(request, { 'ui.theme': ThemeId.Dracula });
  await page.setViewportSize(MIN_WINDOW);
  const keyword = '费用核验S92';
  const first = workbenchTodoSchema.parse(
    await record(request, '/todos/upsert', { title: keyword + ' 华南', date: '2033-11-08' }),
  );
  const other = workbenchTodoSchema.parse(
    await record(request, '/todos/upsert', { title: keyword + ' 华北', date: '2033-11-08' }),
  );
  try {
    await page.goto('/?assistant=true');
    const composer = page.getByLabel('告诉助手，或开始任务');
    await composer.fill('保留我写的说明 S92');
    await page.keyboard.press('ControlOrMeta+k');
    const panel = page.getByRole('dialog', { name: '命令面板' });
    await panel.getByRole('combobox').fill(keyword);
    await expect(panel.getByRole('option', { name: /费用核验S92 华北/ })).toBeVisible();
    await panel.getByRole('option', { name: /费用核验S92 华南/ }).click();
    await expect(page.getByText(first.title, { exact: true })).toBeVisible();
    await expect(page.getByRole('complementary', { name: '应用助手' })).toBeHidden();
    await page.goBack();
    await expect(composer).toHaveValue('保留我写的说明 S92');
    await record(request, '/todos/upsert', { id: first.id, title: '顺延核验 S92', date: '2033-11-19' });
    await page.goForward();
    await expect(page.getByRole('heading', { name: /11 月 19 日/ })).toBeVisible();
    await expect(page.getByText('顺延核验 S92', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '待办操作' })).toBeFocused();
    await page.screenshot({ path: info.outputPath('todo-moved.png'), animations: 'disabled' });
    await page.goBack();
    await expect(composer).toHaveValue('保留我写的说明 S92');
    await expect(await request.delete(wb + '/todos/' + first.id, { headers: AUTH })).toBeOK();
    await page.goForward();
    await expect(page.getByText('待办已删除')).toBeVisible();
    await expect(page.getByText(other.title, { exact: true })).toHaveCount(0);
    await page.goBack();
    await expect(composer).toHaveValue('保留我写的说明 S92');
  } finally {
    for (const id of [first.id, other.id]) await request.delete(wb + '/todos/' + id, { headers: AUTH });
  }
});

test('5A · 笔记打开后删除，前进不转到同词的另一篇', async ({ page, request }) => {
  const save = async (title: string, content: string) =>
    workbenchNoteSchema.parse(await record(request, '/notes/save', { title, content }));
  const note = await save('账户核对 V84', '汇总收单渠道');
  const other = await save('账户核对 V85', '本周暂缓');
  try {
    await page.goto('/?assistant=true');
    await expect(page.getByLabel('告诉助手，或开始任务')).toBeVisible();
    await page.keyboard.press('ControlOrMeta+k');
    const command = page.getByRole('dialog', { name: '命令面板' });
    // 较慢的会话搜索完成后，加载项消失。已用键盘选中的结果不能换成下一条。
    const held = await holdReply(page, `${API_BASE}/assistant/search?*`);
    const option = command.getByRole('option', { name: /账户核对 V8/ }).first();
    try {
      const input = command.getByRole('combobox');
      await input.fill('账户核对');
      await expect(option).toBeVisible();
      await expect(command.getByText('正在加载…')).toBeVisible();
      await held.received;
      await input.press('ArrowDown');
      await expect(option).toHaveAttribute('aria-selected', 'true');
    } finally {
      held.release();
    }
    await expect(command.getByText('正在加载…')).toHaveCount(0);
    await expect(option).toHaveAttribute('aria-selected', 'true');
    const picked = (await option.textContent())?.includes(note.title) ? note : other;
    await page.keyboard.press('Enter');
    await expect(page.getByPlaceholder('写下排查记录')).toHaveValue(picked.content);
    await expect(page.getByPlaceholder('写下排查记录')).toBeFocused();
    await page.goBack();
    await expect(page.getByLabel('告诉助手，或开始任务')).toBeVisible();
    await expect(await request.delete(wb + '/notes/' + picked.id, { headers: AUTH })).toBeOK();
    await page.goForward();
    await expect(page.getByText('笔记已删除')).toBeVisible();
    await expect(page.getByPlaceholder('写下排查记录')).toHaveCount(0);
  } finally {
    for (const id of [note.id, other.id]) await request.delete(wb + '/notes/' + id, { headers: AUTH });
  }
});

test('5A · 原地再次搜索同一待办会重读顺延日期，后台更新不改变当前输入', async ({ page, request }) => {
  const title = '重新核对渠道 A808';
  const todo = workbenchTodoSchema.parse(await record(request, '/todos/upsert', { title, date: '2033-11-21' }));
  try {
    await page.goto('/workbench');
    const input = page.getByPlaceholder('随手记下今天的进展');
    await expect(input).toBeVisible();
    const open = async () => {
      await page.keyboard.press('ControlOrMeta+k');
      const panel = page.getByRole('dialog', { name: '命令面板' });
      await panel.getByRole('combobox').fill('A808');
      await panel.getByRole('option', { name: new RegExp(title) }).click();
    };
    await open();
    await expect(page.getByRole('heading', { name: /11 月 21 日/ })).toBeVisible();
    await expect(page.getByText(title, { exact: true })).toBeVisible();
    await input.fill('仍在编辑二十一日工作志');
    await record(request, '/todos/upsert', { id: todo.id, date: '2033-11-22' });
    await expect(page.getByText(title, { exact: true })).toHaveCount(0);
    await expect(input).toBeFocused();
    await expect(input).toHaveValue('仍在编辑二十一日工作志');
    await open();
    await expect(page.getByRole('heading', { name: /11 月 22 日/ })).toBeVisible();
    await expect(page.getByText(title, { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '待办操作' })).toBeFocused();
  } finally {
    await request.delete(`${wb}/todos/${todo.id}`, { headers: AUTH });
  }
});

test('5A · 窄窗里大量会话结果到达，光标下的笔记保持高亮且可见，回车打开原笔记', async ({
  page,
  request,
  ownConversation,
}) => {
  await page.setViewportSize(MIN_WINDOW);
  const keyword = '清单 R725';
  for (let i = 0; i < 12; i++) {
    const reply = await request.post(`${API_BASE}/assistant/conversations`, {
      headers: AUTH,
      data: { title: `渠道${i} ${keyword}` },
    });
    await expect(reply).toBeOK();
    ownConversation((await reply.json()).id);
  }
  const note = workbenchNoteSchema.parse(
    await record(request, '/notes/save', { title: '检查' + keyword, content: '核对被选中的渠道' }),
  );
  try {
    await page.goto('/?assistant=true');
    await expect(page.getByLabel('告诉助手，或开始任务')).toBeVisible();
    await page.keyboard.press('ControlOrMeta+k');
    const panel = page.getByRole('dialog', { name: '命令面板' });
    const hit = panel.getByRole('option', { name: /检查清单 R725/ });
    const held = await holdReply(page, `${API_BASE}/assistant/search?*`);
    try {
      await panel.getByRole('combobox').fill(keyword);
      await hit.hover();
      await expect(hit).toHaveAttribute('aria-selected', 'true');
      await held.received;
    } finally {
      held.release();
    }
    await expect(panel.getByRole('option', { name: /渠道\d+ 清单 R725/ })).toHaveCount(12);
    await expect(hit).toBeInViewport({ ratio: 1 });
    await expect(hit).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('Enter');
    await expect(page.getByPlaceholder('写下排查记录')).toHaveValue(note.content);
    await expect(page.getByPlaceholder('写下排查记录')).toBeFocused();
  } finally {
    await request.delete(`${wb}/notes/${note.id}`, { headers: AUTH });
  }
});
