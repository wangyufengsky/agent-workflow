import { randomUUID } from 'node:crypto';
import { type APIRequestContext, expect, type Page } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { holdReply } from './collaboration-samples.ts';
import { API_BASE, AUTH } from './env.ts';
import { createProject, queueAssistantTurn } from './helpers.ts';

const messages = (page: Page) => page.getByTestId('home-messages');
const rail = (page: Page) => page.getByRole('complementary', { name: '项目与会话' });
const input = (page: Page) => page.getByLabel('告诉助手，或开始任务', { exact: true });
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

async function post(request: APIRequestContext, path: string, data: Record<string, unknown>) {
  const result = await request.post(API_BASE + path, { headers: AUTH, data });
  expect(result.ok()).toBeTruthy();
  return result;
}

async function search(page: Page, text: string) {
  await page.keyboard.press('ControlOrMeta+k');
  await page.getByRole('dialog').getByRole('combobox').fill(text);
  await page.getByRole('option').filter({ hasText: text }).first().click();
}

test('按真实目录区分重名项目，悬停、右键和键盘共享项目菜单，支持排序与置顶', async ({ page, request }) => {
  const a = await createProject(request, null);
  const b = await createProject(request, null);
  for (const project of [a, b]) {
    expect(
      (await request.patch(API_BASE + '/projects/' + project.id, { headers: AUTH, data: { name: '结算服务' } })).ok(),
    ).toBeTruthy();
  }
  await page.setViewportSize({ width: 1440, height: 850 });
  await page.goto('/');
  const project = rail(page).getByRole('button', { name: '结算服务 ' + a.repoPath, exact: true });
  await project.hover();
  await project.click({ button: 'right' });
  const details = rail(page).getByRole('link', { name: '项目详情' });
  await expect(details).toHaveAttribute('href', '/projects/' + a.id);
  await expect(rail(page).getByRole('link', { name: '数据库' })).toHaveAttribute('href', new RegExp(a.id));
  await button(page, '置顶项目').click();
  await button(page, '项目排序与筛选').click();
  await button(page, '按名称排序').click();
  await page.reload();
  await expect(
    rail(page)
      .getByRole('button', { name: /^结算服务 / })
      .first(),
  ).toHaveAttribute('title', a.repoPath);
  await project.press('ArrowRight');
  await expect(details).toBeVisible();
  await rail(page).getByRole('link', { name: '编辑项目' }).click();
  await expect(page).toHaveURL(new RegExp(a.id + '#project-name'));
  await expect(page.getByRole('main').getByText(a.repoPath, { exact: true })).toBeVisible();
});

test('长列表先显示五条，查找会展开折叠的目标并定位，连续新对话不写空记录', async ({ page, request }) => {
  const owner = await createProject(request, null);
  const chats: string[] = [];
  try {
    for (let i = 1; i <= 7; i++) {
      const res = await post(request, '/assistant/conversations', { projectId: owner.id, title: '追溯入账流水' + i });
      const { id }: { id: string } = await res.json();
      chats.push(id);
    }
    await page.setViewportSize({ width: 1440, height: 700 });
    await page.goto('/');
    const group = rail(page).getByRole('region', { name: owner.name, exact: true });
    await expect(group.getByRole('button', { name: /^追溯入账流水/ })).toHaveCount(5);
    await expect(group.getByRole('button', { name: '追溯入账流水1', exact: true })).toHaveCount(0);
    await group.getByRole('button', { name: '展开显示 2 条' }).click();
    await expect(group.getByRole('button', { name: /^追溯入账流水/ })).toHaveCount(7);
    await group.getByRole('button', { name: '收起', exact: true }).click();
    await button(page, '项目排序与筛选').click();
    await button(page, '折叠全部项目').click();
    await expect(group.getByRole('button', { name: /^追溯入账流水/ })).toHaveCount(0);
    await search(page, '追溯入账流水1');
    await expect(group.getByRole('button', { name: '追溯入账流水1', exact: true })).toBeInViewport();
    await expect(button(page, '切换对话')).toHaveAttribute('title', '追溯入账流水1');
    await button(page, '项目排序与筛选').click();
    await button(page, '折叠全部项目').click();
    await search(page, '追溯入账流水1');
    await expect(group.getByRole('button', { name: '追溯入账流水1', exact: true })).toBeInViewport();
    await page.keyboard.press('ControlOrMeta+n');
    await expect(button(page, '会话项目')).toHaveAccessibleDescription(owner.name);
    await input(page).fill('只在项目内保留的草稿');
    await page.keyboard.press('ControlOrMeta+n');
    await expect(input(page)).toHaveValue('只在项目内保留的草稿');
    await button(page, '新建独立对话').click();
    await expect(input(page)).toHaveValue('');
    await button(page, `在${owner.name}中新建对话`).click();
    await expect(input(page)).toHaveValue('只在项目内保留的草稿');
    const response = await request.get(API_BASE + '/assistant/conversations', { headers: AUTH });
    const { items }: { items: { projectId: string }[] } = await response.json();
    expect(items.filter((c) => c.projectId === owner.id)).toHaveLength(7);
  } finally {
    for (const id of chats)
      expect((await request.delete(API_BASE + '/assistant/conversations/' + id, { headers: AUTH })).ok()).toBeTruthy();
  }
});

test('按委派关系嵌套真实子会话，旧链接、消息检索都可打开详情并返回主会话', async ({ page, request }) => {
  const owner = await createProject(request, null);
  const main = await post(request, '/assistant/development/conversations', {
    projectId: owner.id,
    kind: 'direct',
    agentId: 'plan',
  });
  const { id }: { id: string } = await main.json();
  const ids = [id];
  await page.setViewportSize({ width: 1500, height: 820 });
  try {
    await post(request, '/dev/fake-opencode/scripts', {
      match: { agent: 'aw-development-readonly', directory: owner.repoPath },
      steps: [{ type: 'text', text: '委派查询校验已完成' }],
    });
    const delegated = await post(request, `/assistant/conversations/${id}/delegations`, {
      requestId: randomUUID(),
      goal: '核查委派入账情况',
      expected: '列出状态',
      agentId: 'readonly',
      isolated: false,
      allowWrite: false,
    });
    const { childId }: { childId: string } = await delegated.json();
    ids.unshift(childId);
    const path = API_BASE + '/assistant/conversations/' + id + '/delegations';
    await page.route(path, (route) => route.abort('failed'));
    await page.goto('/?conversation=' + childId);
    await expect(page).toHaveURL(new RegExp('conversation=' + id));
    const retry = page.getByRole('main').getByRole('button', { name: '重试' });
    await expect(retry).toBeVisible();
    await page.unroute(path);
    await retry.click();
    const detail = page.getByRole('complementary', { name: '子智能体' });
    const original = detail.getByRole('link', { name: '查看子对话与工具记录' });
    await expect(page).toHaveURL(new RegExp('conversation=' + id));
    await expect(detail).toContainText('核查委派入账情况');
    await expect(detail).toContainText('委派查询校验已完成');
    await expect(rail(page).getByText(/核查委派入账情况/)).toHaveCount(1);
    await original.click();
    const backToParent = page.getByRole('link', { name: '返回主会话' });
    await expect(backToParent).toBeVisible();
    await expect(messages(page)).toContainText('核查委派入账情况');
    await expect(messages(page)).toContainText('委派查询校验已完成');
    await backToParent.click();
    await expect(page).toHaveURL(new RegExp(id));
    await search(page, '委派查询校验已完成');
    await expect(page).toHaveURL(new RegExp('conversation=' + id));
    await expect(detail).toContainText('核查委派入账情况');
    await page.getByRole('tab', { name: '协作', exact: true }).click();
    await expect(page.getByRole('complementary', { name: '协作' })).toBeVisible();
    await search(page, '委派查询校验已完成');
    await expect(detail).toContainText('核查委派入账情况');
    await original.click();
    await expect(backToParent).toBeVisible();
    await expect(messages(page)).toContainText('核查委派入账情况');
    await expect(messages(page).locator('[data-kind="text"]:focus')).toContainText('委派查询校验已完成');
    await page.goBack();
    await expect(page).toHaveURL(new RegExp(id));
    await expect(detail).toContainText('核查委派入账情况');
    await page.goForward();
    await expect(backToParent).toBeVisible();
    await expect(messages(page)).toContainText('核查委派入账情况');
    const answer = messages(page).locator('[data-kind="text"]').filter({ hasText: '委派查询校验已完成' });
    await answer.getByRole('button', { name: '从这里分支' }).click();
    await page.getByLabel('分支对话名称').fill('委派后另开讨论');
    await button(page, '创建分支').click();
    await expect(rail(page).getByRole('button', { name: '委派后另开讨论', exact: true })).toBeVisible();
    await expect(backToParent).toHaveCount(0);
    const fork = new URL(page.url()).searchParams.get('conversation');
    if (!fork || fork === id || fork === childId) throw new Error('Missing branch');
    await button(page, '返回分支起点').click();
    await expect(answer.locator('[data-source-seq]')).toBeFocused();
    await expect(backToParent).toBeVisible();
    await expect(messages(page)).toContainText('核查委派入账情况');
    expect(await request.delete(API_BASE + '/assistant/conversations/' + fork, { headers: AUTH })).toBeOK();
    await backToParent.click();
    await expect(page).toHaveURL(new RegExp('conversation=' + id));
    await button(page, '切换对话').click();
    await page.getByRole('menuitem', { name: '删除这个对话' }).click();
    await page.getByRole('dialog').getByRole('button', { name: '删除这个对话' }).click();
    await expect(page.getByRole('heading', { name: '新对话' })).toBeVisible();
    ids.pop();
    await expect(rail(page).getByText(/核查委派入账情况/)).toHaveCount(0);
    await search(page, '委派查询校验已完成');
    await expect(page).toHaveURL(new RegExp(childId));
    await expect(messages(page).locator('[data-kind="text"]:focus')).toContainText('委派查询校验已完成');
    await expect(page.getByText('委派记录 · 主会话已删除')).toBeVisible();
    await expect(page.getByRole('link', { name: '返回主会话' })).toHaveCount(0);
    await page.goto('/?conversation=' + childId);
    await expect(page.getByText('委派记录 · 主会话已删除')).toBeVisible();
    await expect(messages(page)).toContainText('委派查询校验已完成');
    await expect(rail(page).getByText(/核查委派入账情况/)).toHaveCount(0);
  } finally {
    for (const target of ids)
      expect(
        (await request.delete(API_BASE + '/assistant/conversations/' + target, { headers: AUTH })).ok(),
      ).toBeTruthy();
  }
});

test('输入法选词不提交，Shift 换行，Enter 提交，检查 Skill、计划、附件快捷键与模型上下文', async ({
  page,
  request,
}) => {
  await createProject(request, null);
  await page.goto('/');
  const text = input(page);
  await text.fill('核对');
  await text.dispatchEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true });
  await text.press('Shift+Enter');
  await expect(text).toHaveValue('核对\n');
  await text.pressSequentially('123');
  await button(page, '添加资料与上下文').click();
  await page.getByRole('menuitem', { name: '添加 Skill' }).click();
  await expect(page.getByRole('listbox', { name: '选择 Skill' })).toBeVisible();
  await text.press('Escape');
  await button(page, '添加资料与上下文').click();
  await page.getByRole('menuitem', { name: '计划模式' }).click();
  await expect(page.getByRole('dialog', { name: '新建开发对话' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(text).toHaveValue('核对\n123');
  const pick = page.waitForEvent('filechooser');
  await page.keyboard.press('ControlOrMeta+u');
  await (await pick).setFiles({ name: '说明.txt', mimeType: 'text/plain', buffer: Buffer.from('金额') });
  await expect(button(page, '查看 说明.txt')).toBeVisible();
  await queueAssistantTurn(request, [
    { type: 'text', text: '已核对附件' },
    { type: 'usage', input: 543, output: 16 },
  ]);
  await text.press('Enter');
  await expect(messages(page)).toContainText('已核对附件');
  await expect(messages(page).getByTestId('assistant-user-message')).toHaveText('核对\n123');
  await expect(text).toHaveValue('');
  await button(page, '助手用量').focus();
  await expect(page.getByRole('tooltip')).toContainText('上下文窗口');
  await expect(page.getByRole('tooltip')).toContainText('543');
  await messages(page).getByRole('button', { name: '发起协作' }).click();
  const dialog = page.getByRole('dialog', { name: '发起协作' });
  await expect(dialog.getByRole('button', { name: '开发任务' })).toBeVisible();
  await expect(dialog.getByRole('button', { name: '知识问答' })).toBeVisible();
  await expect(dialog.getByRole('button', { name: '制作 PPT' })).toBeVisible();
  await dialog.getByRole('button', { name: '知识问答' }).click();
  const knowledge = page.getByRole('dialog', { name: '知识问答' });
  await expect(knowledge.getByRole('textbox', { name: '向项目提问' })).toHaveValue('已核对附件');
  await knowledge.getByRole('button', { name: '取消' }).click();
  await expect(
    page.getByRole('region', { name: '对话工具' }).getByRole('button', { name: '协作', exact: true }),
  ).toBeVisible();
});

test('项目草稿权限与普通对话隔离，切换设置并返回后仍显示原本选择', async ({ page, request }) => {
  const project = await createProject(request, null);
  await page.goto('/');
  const openProject = button(page, `在${project.name}中新建对话`);
  await openProject.click();
  await input(page).fill('保存权限草稿');
  await button(page, '对话权限 · 始终询问').click();
  await page.getByRole('button', { name: /^帮我批准/ }).click();
  await expect(button(page, '对话权限 · 帮我批准')).toBeVisible();
  await button(page, '新建独立对话').click();
  await expect(input(page)).toHaveValue('');
  await expect(button(page, '对话权限 · 始终询问')).toBeVisible();
  await openProject.click();
  await expect(button(page, '对话权限 · 帮我批准')).toBeVisible();
  await page.keyboard.press('ControlOrMeta+,');
  await expect(page).toHaveURL(/settings/);
  await page.goBack();
  await expect(input(page)).toHaveValue('保存权限草稿');
  await expect(button(page, '对话权限 · 帮我批准')).toBeVisible();
});

test('侧栏创建项目会话时换项目，原请求按原目标发出且不会抢走焦点', async ({ page, request }) => {
  const a = await createProject(request, null);
  const b = await createProject(request, null);
  await page.goto('/settings');
  await page.getByRole('button', { name: /打开助手/ }).click();
  const panel = page.getByRole('complementary', { name: '应用助手' });
  const change = async (name: string) => {
    await panel.getByRole('button', { name: '会话项目' }).click();
    await panel.getByRole('menuitemradio', { name, exact: true }).click();
  };
  await panel.getByRole('button', { name: '新对话' }).click();
  await change(a.name);
  const editor = panel.getByLabel('发给助手的消息');
  await editor.fill('确认原项目的变更');
  await queueAssistantTurn(request, [{ type: 'text', text: '已收到原项目消息' }]);
  const conversations = API_BASE + '/assistant/conversations';
  const create = await holdReply(page, conversations);
  const created = page.waitForResponse((r) => r.url() === conversations && r.request().method() === 'POST');
  const sent = page.waitForResponse((r) => r.url().endsWith('/messages') && r.request().method() === 'POST');
  try {
    await editor.press('Enter');
    await create.received;
    await change(b.name);
    await editor.fill('另一项目的草稿');
    await expect(panel.getByRole('button', { name: '发送', exact: true })).toBeEnabled();
    await editor.press('ArrowLeft');
  } finally {
    create.release();
  }
  const target = await (await created).json();
  expect(target.projectId).toBe(a.id);
  const result = await sent;
  expect(result.url()).toBe(conversations + '/' + target.id + '/messages');
  expect(result.request().postDataJSON().text).toBe('确认原项目的变更');
  expect(result.ok()).toBe(true);
  await expect(panel.getByRole('button', { name: '发送', exact: true })).toBeEnabled();
  await expect(editor).toHaveValue('另一项目的草稿');
  await expect(editor).toBeFocused();
  expect(await editor.evaluate((el: HTMLTextAreaElement) => el.selectionStart)).toBe('另一项目的草'.length);
  await expect(panel.getByRole('button', { name: '会话项目' })).toHaveAccessibleDescription(b.name);
  await change(a.name);
  await expect(editor).toHaveValue('');
  await change(b.name);
  await expect(editor).toHaveValue('另一项目的草稿');
});

test('旧会话首发受理时，不迁走在别处重新打开的同项目草稿', async ({ page, request }) => {
  const a = await createProject(request, null);
  const b = await createProject(request, null);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/?assistantProjectId=' + a.id);
  await input(page).fill('先发出第一条');
  const reply = await holdReply(page, API_BASE + '/assistant/conversations/*/messages');
  try {
    await input(page).press('Enter');
    await reply.received;
    await button(page, `在${b.name}中新建对话`).click();
    await button(page, `在${a.name}中新建对话`).click();
    await input(page).fill('这次开的新对话');
  } finally {
    reply.release();
  }
  await expect(button(page, '发送')).toBeEnabled();
  await expect(input(page)).toHaveValue('这次开的新对话');
  await expect(input(page)).toBeFocused();
  await expect(page).toHaveURL(
    (url) => url.searchParams.get('assistantProjectId') === a.id && !url.searchParams.has('conversation'),
  );
});

test('首发被拒后改在已创建的会话发言，再开新对话不会误发给它', async ({ page, request }) => {
  const a = await createProject(request, null);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/?assistantProjectId=${a.id}`);
  const postMessage = () =>
    page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/messages'));
  const rejected = postMessage();
  await input(page).fill('长'.repeat(20_001));
  await input(page).press('Enter');
  const first = await rejected;
  expect(first.status()).toBe(400);
  await rail(page)
    .getByRole('region', { name: a.name, exact: true })
    .getByRole('button', { name: '新对话', exact: true })
    .click();
  await expect(page).toHaveURL((url) => url.searchParams.get('conversation') === first.url().split('/').at(-2));
  await input(page).fill('已从原会话发送');
  const accepted = postMessage();
  await input(page).press('Enter');
  expect((await accepted).url()).toBe(first.url());
  await expect(messages(page)).toContainText('已从原会话发送');
  await button(page, `在${a.name}中新建对话`).click();
  await input(page).fill('另一件事');
  const next = postMessage();
  await input(page).press('Enter');
  expect((await next).url()).not.toBe(first.url());
  await expect(messages(page)).toContainText('另一件事');
  await expect(messages(page)).not.toContainText('已从原会话发送');
});

test('首发期间收紧权限，新草稿不能发进之前的高权限会话', async ({ page, request }) => {
  const project = await createProject(request, null);
  await page.goto('/?assistantProjectId=' + project.id);
  await button(page, '对话权限 · 始终询问').click();
  await page.getByRole('button', { name: /^帮我批准/ }).click();
  await input(page).fill('先做例行整理');
  const reply = await holdReply(page, API_BASE + '/assistant/conversations/*/messages');
  const sends = () => page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/messages'));
  const first = sends();
  try {
    await input(page).press('Enter');
    await reply.received;
    await button(page, '对话权限 · 帮我批准').click();
    await page.getByRole('button', { name: /^始终询问/ }).click();
    await input(page).fill('这件事先问我');
  } finally {
    reply.release();
  }
  const before = await first;
  await expect(button(page, '发送')).toBeEnabled();
  await expect(button(page, '对话权限 · 始终询问')).toBeVisible();
  await expect(input(page)).toHaveValue('这件事先问我');
  await expect(input(page)).toBeFocused();
  const second = sends();
  await input(page).press('Enter');
  const after = await second;
  expect(after.url()).not.toBe(before.url());
  expect((await after.json()).permissionMode).toBe('ask');
  await expect(messages(page)).toContainText('这件事先问我');
});

test('首发受理时目标已从侧栏删除，不迁走剩余输入', async ({ page, request }) => {
  const project = await createProject(request, null);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/?assistantProjectId=' + project.id);
  await input(page).fill('临时查看');
  const reply = await holdReply(page, API_BASE + '/assistant/conversations/*/messages');
  const group = rail(page).getByRole('region', { name: project.name, exact: true });
  const manage = group.getByRole('button', { name: /^管理对话 ·/ });
  try {
    await input(page).press('Enter');
    await reply.received;
    await group.hover();
    await manage.focus();
    await manage.press('Enter');
    await group.getByRole('button', { name: '删除这个对话' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: '删除这个对话' }).click();
    // 确认框打开时侧栏也会被隐藏，只有关闭后才能确认对话已删除并重新编辑草稿。
    await expect(dialog).toHaveCount(0);
    await expect(manage).toHaveCount(0);
    await input(page).fill('要继续编辑的内容');
    await expect(input(page)).toHaveValue('要继续编辑的内容');
    await expect(input(page)).toBeFocused();
  } finally {
    reply.release();
  }
  await expect(button(page, '发送')).toBeEnabled();
  await expect(input(page)).toHaveValue('要继续编辑的内容');
  await expect(input(page)).toBeFocused();
  await expect(page).toHaveURL((url) => !url.searchParams.has('conversation'));
});
