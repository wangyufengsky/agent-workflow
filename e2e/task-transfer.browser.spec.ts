import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import {
  addFromMenu,
  createProject,
  git,
  newConversation,
  passReview,
  patchSettings,
  queueAssistantTurn,
  queueResearchTurn,
  queueTurn,
  submitResult,
  TASK_RUN_TIMEOUT_MS,
} from './helpers.ts';

test('业务页从助手消息发起协作，取消仍留在原页', async ({ page, request }) => {
  await createProject(request, null);
  await queueAssistantTurn(request, [{ type: 'text', text: '可以先从这段资料开始。' }]);
  await page.goto('/settings');
  await expect(page.getByRole('main').getByRole('heading', { name: '设置', exact: true })).toBeVisible();
  await page.keyboard.press('ControlOrMeta+j');
  const panel = page.getByRole('complementary', { name: '应用助手' });
  await newConversation(panel);
  const input = panel.getByLabel('发给助手的消息');
  await input.fill('整理这段资料');
  await input.press('ControlOrMeta+Enter');
  await expect(panel).toContainText('可以先从这段资料开始。');
  await panel.getByRole('button', { name: '发起协作', exact: true }).last().click();
  await page.getByRole('dialog', { name: '发起协作' }).getByRole('button', { name: '制作 PPT', exact: true }).click();
  const form = page.getByRole('dialog', { name: '制作 PPT', exact: true });
  await form.getByRole('button', { name: '取消' }).click();
  await expect(form).toHaveCount(0);
  await expect(page).toHaveURL(/\/settings/);
  await expect(panel).toContainText('可以先从这段资料开始。');
});

test('问答权限按真实尝试关联，协作与待处理可在同一问答处理一次', async ({ page, request }) => {
  const project = await createProject(request, null);
  await queueResearchTurn(request, project, [
    { type: 'permission', permission: 'bash', patterns: ['ls src/inquiry'] },
    { type: 'error', name: 'APIError', message: '本轮问答已结束' },
  ]);
  await page.goto('/?assistantProjectId=' + project.id);
  await page.getByRole('button', { name: '发起协作', exact: true }).click();
  await page.getByRole('dialog', { name: '发起协作' }).getByRole('button', { name: '知识问答', exact: true }).click();
  const form = page.getByRole('dialog', { name: '知识问答' });
  await form.getByLabel('向项目提问').fill('项目的查询入口在哪里？');
  await form.getByRole('button', { name: '发送', exact: true }).click();
  const detail = page.getByRole('complementary', { name: '知识问答' });
  await expect(detail).toBeVisible();
  const tools = page.getByRole('region', { name: '对话工具' });
  await tools.getByRole('button', { name: '协作 1', exact: true }).click();
  const panel = page.getByRole('complementary', { name: '协作' });
  const pending = panel.getByRole('region', { name: '需要你处理' });
  await pending.getByRole('button', { name: /待处理 1/ }).click();
  const permission = detail.getByTestId('inbox-permission');
  await expect(permission).toContainText('ls src/inquiry');
  const resolved = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/resolve'));
  await permission.getByRole('button', { name: '拒绝', exact: true }).click();
  expect((await resolved).ok()).toBe(true);
  await expect(permission).toHaveCount(0);
  await page.getByRole('tab', { name: '协作', exact: true }).click();
  await expect(panel.getByRole('region', { name: '已停止或失败' })).toContainText('项目的查询入口在哪里');
  await expect(pending).toHaveCount(0);
});

test('从讨论选取材料，取消不建任务，重复确认回到同一草稿，任务与消息可往返', async ({ page, request }) => {
  await patchSettings(request, { 'ui.theme': 'codex' });
  const project = await createProject(request, null);
  await queueAssistantTurn(request, [{ type: 'text', text: '建议增加总价的回归测试' }]);
  await page.goto('/?assistantProjectId=' + project.id);
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  await input.fill('修复购物车总价');
  await input.press('ControlOrMeta+Enter');
  await expect(page.getByTestId('home-messages')).toContainText('建议增加总价的回归测试');
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const dialog = page.getByRole('dialog', { name: '转为任务' });
  const requirement = dialog.getByLabel('需求', { exact: true });
  const tasks = async () => {
    const r = await request.get(API_BASE + '/tasks', { headers: AUTH, params: { projectId: project.id } });
    expect(r.ok()).toBe(true);
    return (await r.json()).items;
  };
  await page.setViewportSize({ width: 1024, height: 700 });
  await page.getByRole('region', { name: '对话工具' }).getByRole('button', { name: /^协作/ }).click();
  await button('转为任务').click();
  await expect(dialog).toContainText('起始提交');
  await expect(dialog).toContainText('流程角色');
  await expect(requirement).toHaveValue('修复购物车总价');
  await requirement.fill('这次先不提交');
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  expect(await tasks()).toHaveLength(0);
  const save = async () => {
    await button('转为任务').click();
    await dialog.getByText('从讨论中添加').click();
    await dialog.getByRole('button', { name: '加入需求' }).last().click();
    await expect(requirement).toHaveValue(/建议增加总价的回归测试/);
    await requirement.fill('实现总价检查并验证回归');
    await dialog.getByRole('button', { name: '保存草稿' }).click();
    const detail = page.getByRole('complementary', { name: '任务详情' });
    await expect(detail).toContainText('实现总价检查并验证回归');
    await expect(detail).toContainText(project.name);
    await detail.getByRole('link', { name: '打开完整任务' }).click();
    await expect(page.getByRole('heading', { name: '实现总价检查并验证回归' })).toBeVisible();
  };
  await save();
  const first = page.url();
  await page.getByRole('link', { name: '返回原讨论' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(
    page
      .getByTestId('home-messages')
      .locator('[data-message-key]')
      .filter({ hasText: '建议增加总价的回归测试' })
      .locator('[data-source-seq]'),
  ).toBeFocused();
  await expect(page.getByTestId('home-messages').getByTestId('entity-card')).toContainText('实现总价检查并验证回归');
  await page.getByRole('region', { name: '对话工具' }).getByRole('button', { name: '协作 1', exact: true }).click();
  await expect(
    page
      .getByRole('complementary', { name: '协作' })
      .getByRole('region')
      .getByRole('button', { name: /实现总价检查并验证回归/ }),
  ).toHaveCount(1);
  await save();
  expect(page.url()).toBe(first);
  expect(await tasks()).toHaveLength(1);
});

test('转任务打开时读取开发目录，提交移动后更新基准仍保留需求与已选资料', async ({ request, page }) => {
  await patchSettings(request, { 'ui.theme': 'dracula' });
  const project = await createProject(request, null);
  const created = await request.post(`${API_BASE}/assistant/development/conversations`, {
    headers: AUTH,
    data: { projectId: project.id, kind: 'direct' },
  });
  expect(created.status()).toBe(201);
  const { id }: { id: string } = await created.json();
  try {
    const message = await request.post(`${API_BASE}/assistant/conversations/${id}/messages`, {
      headers: AUTH,
      data: { text: '核对转任务基准', context: { page: 'home', params: {} } },
    });
    expect(message.ok()).toBe(true);
    await page.goto(`/?conversation=${id}`);
    await page.getByRole('region', { name: '对话工具' }).getByRole('button', { name: /^协作/ }).click();
    const transfer = page.getByRole('button', { name: '转为任务', exact: true });
    await expect(transfer).toBeVisible();
    const gitHere = (...args: string[]) => git(project.repoPath, ...args);
    gitHere('checkout', '-b', 'feature-demo');
    gitHere('commit', '--allow-empty', '-m', 'feature');
    const initial = gitHere('rev-parse', 'HEAD');
    await writeFile(join(project.repoPath, 'sample.md'), 'working note');
    await transfer.click();
    const dialog = page.getByRole('dialog', { name: '转为任务' });
    const button = (name: string) => dialog.getByRole('button', { name, exact: true });
    const ref = dialog.getByLabel('起始分支、标签或提交');
    await expect(ref).toHaveValue('feature-demo');
    await expect(dialog).toContainText('起始提交 · ' + initial);
    const requirement = dialog.getByLabel('需求', { exact: true });
    await requirement.fill('保留这份草稿');
    await button('将当前内容作为资料').click();
    await button('带入').click();
    gitHere('commit', '--allow-empty', '-m', 'updated');
    const current = gitHere('rev-parse', 'HEAD');
    await button('保存草稿').click();
    await expect(dialog.getByRole('alert')).toContainText('当前基准为 feature-demo · ' + current);
    await expect(dialog).toContainText('起始提交 · ' + initial);
    await button('核对基准').click();
    await expect(dialog).toContainText('起始提交 · ' + current);
    await expect(dialog.getByRole('alert')).toHaveCount(0);
    await expect(requirement).toHaveValue('保留这份草稿');
    await expect(button('文件已选作资料')).toBeVisible();
    await ref.scrollIntoViewIfNeeded();
    await dialog.screenshot({ path: test.info().outputPath('workspace-transfer-dark.png'), animations: 'disabled' });
    await ref.fill('main');
    await button('核对基准').click();
    const main = gitHere('rev-parse', 'main');
    await expect(dialog).toContainText('起始提交 · ' + main);
    const submitted = page.waitForResponse(
      (response) => response.url().endsWith('/assistant/task-transfers') && response.request().method() === 'POST',
    );
    await button('保存草稿').click();
    const response = await submitted;
    expect(response.status()).toBe(201);
    expect(await response.json()).toMatchObject({
      requirement: '保留这份草稿',
      git: { baseCommit: main },
      attachments: [{ origin: { path: 'sample.md' } }],
    });
  } finally {
    const removed = await request.delete(`${API_BASE}/assistant/conversations/${id}`, { headers: AUTH });
    expect(removed.ok()).toBe(true);
  }
});

test('空白页与加号复用三种表单，取消不留空对象，草稿提交后定位创建记录，删除讨论保留任务', async ({
  page,
  request,
}) => {
  const project = await createProject(request, null);
  const chats = async () => {
    const response = await request.get(API_BASE + '/assistant/conversations', { headers: AUTH });
    expect(response.ok()).toBeTruthy();
    const { items }: { items: { projectId: string }[] } = await response.json();
    return items.filter((item) => item.projectId === project.id);
  };
  await page.goto('/?assistantProjectId=' + project.id);
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  await input.fill('核对出纳日结报表');
  const choose = page.getByRole('dialog', { name: '发起协作' });
  await page.getByRole('button', { name: '发起协作', exact: true }).click();
  await choose.getByRole('button', { name: '制作 PPT' }).click();
  const slides = page.getByRole('dialog', { name: '制作 PPT' });
  await expect(slides.getByLabel('这份 PPT 讲什么')).toHaveValue('核对出纳日结报表');
  await slides.getByRole('button', { name: '取消' }).click();
  await addFromMenu(page, '发起协作');
  await choose.getByRole('button', { name: '知识问答' }).click();
  const knowledge = page.getByRole('dialog', { name: '知识问答' });
  await expect(knowledge.getByRole('textbox', { name: '向项目提问' })).toHaveValue('核对出纳日结报表');
  await expect(knowledge.getByRole('combobox', { name: '项目', exact: true })).toHaveValue(project.id);
  await knowledge.getByRole('button', { name: '取消' }).click();
  await addFromMenu(page, '发起协作');
  await choose.getByRole('button', { name: '开发任务' }).click();
  const form = page.getByRole('dialog', { name: '转为任务' });
  await expect(form.getByLabel('需求', { exact: true })).toHaveValue('核对出纳日结报表');
  await form.getByRole('button', { name: '取消' }).click();
  expect(await chats()).toHaveLength(0);
  await expect(input).toHaveValue('核对出纳日结报表');
  await addFromMenu(page, '发起协作');
  await choose.getByRole('button', { name: '开发任务' }).click();
  await form.getByRole('button', { name: '保存草稿' }).click();
  const detail = page.getByRole('complementary', { name: '任务详情' });
  await expect(detail).toContainText('核对出纳日结报表');
  expect(await chats()).toHaveLength(1);
  const task = await detail.getByRole('link', { name: '打开完整任务' }).getAttribute('href');
  expect(task).toMatch(/^\/tasks\//);
  await detail.getByRole('link', { name: '返回原讨论' }).click();
  await expect(page.getByTestId('home-messages').locator('[data-message-key]:focus')).toContainText('核对出纳日结报表');
  await page.getByRole('button', { name: '切换对话', exact: true }).click();
  await page.getByRole('menuitem', { name: '删除这个对话' }).click();
  await page.getByRole('dialog').getByRole('button', { name: '删除这个对话' }).click();
  await expect(page.getByRole('heading', { name: '新对话' })).toBeVisible();
  if (!task) throw new Error('Missing task link');
  await page.goto(task);
  await expect(page.getByRole('heading', { name: '核对出纳日结报表' })).toBeVisible();
  await expect(page.getByText('原讨论已删除，任务保留了确认时的资料。')).toBeVisible();
});

test('任务卡直达阻塞问题，另一入口提交一次，待处理和消息卡同步更新', async ({ request, page }) => {
  const project = await createProject(request, null);
  await page.setViewportSize({ width: 1440, height: 850 });
  const question = '本次对账使用哪种汇率？';
  await queueTurn(request, project, { title: '定位根因' }, [
    { type: 'callTool', name: 'ask_user', args: { question, blocking: true } },
  ]);
  await queueTurn(request, project, { title: '定位根因' }, [submitResult('按收盘汇率')]);
  await queueTurn(request, project, { title: '修复' }, [submitResult('核对汇率')]);
  await queueTurn(request, project, { agent: 'aw-reviewer' }, [passReview]);
  const resolved: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && /\/inbox\/[^/]+\/resolve$/.test(r.url())) resolved.push(r.url());
  });
  await patchSettings(request, { 'ai.askOnUncertainty': true });
  try {
    await page.goto('/?assistantProjectId=' + project.id);
    await page.getByLabel('告诉助手，或开始任务', { exact: true }).fill('日结汇率错了');
    await addFromMenu(page, '发起协作');
    await page.getByRole('dialog', { name: '发起协作' }).getByRole('button', { name: '开发任务' }).click();
    const form = page.getByRole('dialog', { name: '转为任务' });
    await form.getByRole('button', { name: /^开始/ }).click();
    const detail = page.getByRole('complementary', { name: '任务详情' });
    await expect(detail.getByTestId('inbox-question')).toContainText(question);
    const card = page.getByTestId('home-messages').getByTestId('entity-card');
    await expect(card).toHaveCount(1);
    await expect(card).toContainText(question);
    const collaboration = page
      .getByRole('region', { name: '对话工具' })
      .getByRole('button', { name: '协作 1', exact: true });
    await collaboration.click();
    const waiting = page.getByRole('complementary', { name: '协作' }).getByRole('region', { name: '需要你处理' });
    await expect(waiting.getByRole('button', { name: /日结汇率错了/ })).toHaveCount(1);
    await card.getByRole('button', { name: question }).click();
    await expect(detail.getByTestId('inbox-question')).toBeInViewport();
    await detail.getByLabel('输入你的回答……').fill('采用收盘汇率');
    const pending = page.getByRole('button', { name: /^待处理\s*[1-9]/ });
    await pending.click();
    const item = page
      .getByRole('complementary', { name: '待处理' })
      .getByTestId('inbox-question')
      .filter({ hasText: question });
    await expect(item.getByLabel('输入你的回答……')).toHaveValue('采用收盘汇率');
    await item.getByRole('button', { name: '查看任务' }).click();
    await expect(detail.getByLabel('输入你的回答……')).toHaveValue('采用收盘汇率');
    await pending.click();
    await item.getByRole('button', { name: '提交', exact: true }).click();
    await expect(item).toHaveCount(0);
    await expect(card).not.toContainText(question);
    await card.getByRole('button', { name: '打开', exact: true }).click();
    await expect(detail.getByTestId('inbox-question')).toHaveCount(0);
    await expect(detail.getByTestId('result-card')).toContainText('已完成 2 个步骤', { timeout: TASK_RUN_TIMEOUT_MS });
    expect(resolved).toHaveLength(1);
    await expect(collaboration).toBeVisible();
    await expect(card).toContainText('已完成 2 / 2 步');
  } finally {
    await patchSettings(request, { 'ai.askOnUncertainty': false });
  }
});

test('从旧页回复发起任务，搜索跨会话命中后打开同一对象并从完整页定位原回复', async ({ page, request }) => {
  const project = await createProject(request, null);
  const entry = '先排查收据格式，再处理冲正';
  const title = '关联任务检索' + project.id.slice(0, 8);
  await queueAssistantTurn(request, [{ type: 'text', text: entry }]);
  await page.goto('/?assistantProjectId=' + project.id);
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  await input.fill('核对交易结果');
  await input.press('ControlOrMeta+Enter');
  const stream = page.getByTestId('home-messages');
  await expect(stream).toContainText(entry);
  const owner = page.url();
  const id = new URL(owner).searchParams.get('conversation');
  await stream.getByRole('button', { name: '发起协作', exact: true }).click();
  await page.getByRole('dialog', { name: '发起协作' }).getByRole('button', { name: '开发任务' }).click();
  const dialog = page.getByRole('dialog', { name: '转为任务' });
  const requirement = dialog.getByLabel('需求', { exact: true });
  await expect(requirement).toHaveValue(entry);
  await requirement.fill(title);
  await dialog.getByRole('button', { name: '保存草稿' }).click();
  const detail = page.getByRole('complementary', { name: '任务详情' });
  const full = detail.getByRole('link', { name: '打开完整任务' });
  const path = await full.getAttribute('href');
  await expect(stream.getByTestId('entity-card')).toHaveCount(1);
  await page.goto('/settings');
  const url = API_BASE + '/assistant/conversations/' + id;
  for (let index = 1; index <= 18; index++) {
    await queueAssistantTurn(request, [{ type: 'text', text: '已检查凭证 ' + index }]);
    await expect(
      await request.post(url + '/messages', {
        headers: AUTH,
        data: { text: '检查凭证 ' + index, context: { page: 'home', params: {} } },
      }),
    ).toBeOK();
    await expect.poll(async () => (await (await request.get(url, { headers: AUTH })).json()).busy).toBe(false);
  }
  await page.goto(owner);
  await expect(stream).toContainText('已检查凭证 18');
  await expect(stream.getByTestId('entity-card')).toHaveCount(0);
  await expect(stream.getByText(entry, { exact: true })).toHaveCount(0);
  await page.getByRole('region', { name: '对话工具' }).getByRole('button', { name: '协作 1', exact: true }).click();
  const panel = page.getByRole('complementary', { name: '协作' });
  await expect(panel.getByRole('button', { name: new RegExp(title) })).toHaveCount(1);
  await page.keyboard.press('ControlOrMeta+n');
  await page.keyboard.press('ControlOrMeta+k');
  await page.getByRole('dialog').getByRole('combobox').fill(title);
  await page.getByRole('option').filter({ hasText: title }).filter({ hasText: '任务详情' }).click();
  if (!path) throw new Error('Missing task link');
  await expect(full).toHaveAttribute('href', path);
  await full.click();
  await page.getByRole('link', { name: '返回原讨论' }).click();
  await expect(
    stream.locator('[data-message-key]').filter({ hasText: entry }).locator('[data-source-seq]'),
  ).toBeFocused();
  await expect(stream.getByTestId('entity-card')).toHaveCount(1);
});

test('冷启动时协作摘要慢于消息，历史任务卡不逐张查询详情', async ({ page, request }) => {
  const project = await createProject(request, null);
  await queueAssistantTurn(request, [{ type: 'text', text: '请分别核对两种金额' }]);
  await page.goto('/?assistantProjectId=' + project.id);
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  await input.fill('按金额分别处理');
  await input.press('ControlOrMeta+Enter');
  const stream = page.getByTestId('home-messages');
  const button = stream.getByRole('button', { name: '发起协作', exact: true });
  const paths: string[] = [];
  for (const title of ['先核对订金', '再核对尾款']) {
    await button.click();
    await page.getByRole('dialog', { name: '发起协作' }).getByRole('button', { name: '开发任务' }).click();
    const form = page.getByRole('dialog', { name: '转为任务' });
    await form.getByLabel('需求', { exact: true }).fill(title);
    await form.getByRole('button', { name: '保存草稿' }).click();
    const pane = page.getByRole('complementary', { name: '任务详情' });
    await expect(pane).toContainText(title);
    const path = await pane.getByRole('link', { name: '打开完整任务' }).getAttribute('href');
    if (!path) throw new Error('Missing task path');
    paths.push(path);
  }
  await expect(stream.getByTestId('entity-card')).toHaveCount(2);
  const fetched: string[] = [];
  page.on('request', (r) => {
    const path = new URL(r.url()).pathname;
    if (r.method() === 'GET' && paths.some((item) => path.endsWith(item))) fetched.push(path);
  });
  const deferred = Promise.withResolvers<void>();
  const match = '**/assistant/collaborations?*';
  await page.route(match, async (route) => {
    await deferred.promise;
    await route.continue();
  });
  try {
    await page.reload();
    await expect(stream).toContainText('请分别核对两种金额');
  } finally {
    deferred.resolve();
  }
  await expect(stream.getByTestId('entity-card')).toHaveCount(2);
  await expect(stream.getByTestId('entity-card').first()).toContainText('草稿');
  expect(fetched).toEqual([]);
});
