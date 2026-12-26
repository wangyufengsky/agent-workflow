import { ThemeId } from '@aw/shared';
import { type APIRequestContext, expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import { addFromMenu, createProject, patchSettings, queueAssistantTurn } from './helpers.ts';

const forms = [
  ['开发任务', '转为任务', '需求'],
  ['知识问答', '知识问答', '向项目提问'],
  ['PPT', '制作 PPT', '这份 PPT 讲什么'],
] as const;

async function createDevelopment(request: APIRequestContext, projectId: string, kind: 'direct' | 'isolated') {
  const created = await request.post(`${API_BASE}/assistant/development/conversations`, {
    headers: AUTH,
    data: { projectId, kind, agentId: 'build' },
  });
  expect(created.status()).toBe(201);
  const chat: { id: string; workspace: { id: string; kind: string; directory: string } } = await created.json();
  return chat;
}

test('新对话选择项目后，三种入口直接打开表单，取消保留草稿且不创建会话', async ({ page, request }) => {
  const project = await createProject(request, null);
  await page.goto('/?assistant=true');
  const main = page.getByRole('main');
  const button = (name: string) => main.getByRole('button', { name, exact: true });
  await expect(main.getByRole('heading', { name: '今天想做什么？' })).toBeVisible();
  await expect(main.getByRole('link', { name: '浏览器' })).toHaveAttribute('href', '/browser');
  await expect(button('列出我的项目')).toHaveCount(0);
  await button('会话项目').click();
  await main.getByRole('menuitemradio', { name: project.name, exact: true }).click();
  await expect(button('会话项目')).toHaveAccessibleDescription(project.name);
  const input = main.getByLabel('告诉助手，或开始任务');
  const draft = '核对订单状态与退款状态';
  await input.fill(draft);
  for (const [entry, title, field] of forms) {
    await button(entry).click();
    const dialog = page.getByRole('dialog', { name: title, exact: true });
    const textarea = dialog.getByRole('textbox', { name: field, exact: true });
    await expect(textarea).toHaveValue(draft);
    await textarea.fill(`${draft}，补充客户信息`);
    await dialog.getByRole('button', { name: '取消' }).click();
    await expect(input).toHaveValue(draft);
    await expect(button(entry)).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(textarea).toHaveValue(`${draft}，补充客户信息`);
    await textarea.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(button(entry)).toBeFocused();
    await expect(input).toHaveValue(draft);
    await input.fill('换一条需求');
    await button(entry).click();
    await expect(textarea).toHaveValue('换一条需求');
    await dialog.getByRole('button', { name: '取消' }).click();
    await input.fill(draft);
  }
  const response = await request.get(`${API_BASE}/assistant/conversations`, { headers: AUTH });
  expect(response.ok()).toBe(true);
  const { items }: { items: { projectId: string | null }[] } = await response.json();
  expect(items.filter((chat) => chat.projectId === project.id)).toHaveLength(0);
});

test('窄窗口经菜单切模型，放宽后保留选择并能停止生成', async ({ page, request }, info) => {
  await page.setViewportSize({ width: 390, height: 700 });
  await page.goto('/?assistant=true');
  const main = page.getByRole('main');
  const button = (name: string) => main.getByRole('button', { name, exact: true });
  await button('上下文窗口').focus();
  await expect(main.getByRole('tooltip')).toHaveText('上下文窗口 · 未知');
  const trigger = button('对话模型');
  await trigger.press('Enter');
  const model = main.getByRole('combobox', { name: '对话模型' });
  const effort = main.getByRole('combobox', { name: '思考强度' });
  await model.selectOption('opencode/fake-model');
  await effort.selectOption('deep');
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await expect(button('对话权限 · 始终询问')).toBeInViewport();
  await expect(button('发送')).toBeInViewport();
  await page.screenshot({ path: info.outputPath('narrow.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 1500, height: 900 });
  await expect(model).toHaveValue('opencode/fake-model');
  await expect(effort).toHaveValue('deep');
  await page.screenshot({ path: info.outputPath('wide.png'), animations: 'disabled' });
  const add = button('添加资料与上下文');
  await add.press('Enter');
  await main.getByRole('menuitem', { name: '试试问' }).press('Enter');
  const prompt = page.getByRole('group', { name: '试试问' });
  await expect(prompt.getByRole('button', { name: '列出我的项目' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(add).toBeFocused();
  await queueAssistantTurn(request, [{ type: 'text', text: '分析进行中' }, { type: 'hang' }]);
  const input = main.getByLabel('告诉助手，或开始任务');
  await input.fill('分析退款原因');
  await input.press('Enter');
  await expect(page.getByTestId('home-messages')).toContainText('分析进行中');
  await expect(model).toHaveValue('opencode/fake-model');
  await expect(effort).toHaveValue('deep');
  await button('停止').click();
  await expect(button('发送')).toBeVisible();
  await button('助手用量').focus();
  await expect(main.getByRole('tooltip')).toBeInViewport({ ratio: 1 });
});

for (const kind of ['direct', 'isolated'] as const) {
  test(`空开发会话 ${kind} 复用欢迎入口、项目和工作区，切换后保留三项草稿`, async ({
    page,
    request,
    ownConversation,
  }, info) => {
    const project = await createProject(request, null);
    await page.setViewportSize({ width: 1500, height: 900 });
    await patchSettings(request, { 'ui.theme': kind === 'direct' ? ThemeId.Default : ThemeId.Codex });
    const { id, workspace } = await createDevelopment(request, project.id, kind);
    ownConversation(id);
    const main = page.getByRole('main');
    const button = (name: string) => main.getByRole('button', { name, exact: true });
    const input = main.getByLabel('告诉助手，或开始任务', { exact: true });
    const welcome = main.getByRole('heading', { name: '今天想做什么？' });
    const checkOwner = async () => {
      const response = await request.get(`${API_BASE}/assistant/conversations`, { headers: AUTH });
      expect(response.ok()).toBe(true);
      const { items }: { items: { id: string; projectId: string | null }[] } = await response.json();
      expect(items.filter((chat) => chat.projectId === project.id)).toMatchObject([
        { id, workspace: { id: workspace.id, kind, directory: workspace.directory } },
      ]);
      expect(new URL(page.url()).searchParams.get('conversation')).toBe(id);
    };

    await page.goto(`/?conversation=${id}`);
    await expect(input).toBeVisible();
    await expect(button('开发任务')).toBeVisible();
    await expect(welcome).toBeVisible();
    await page.screenshot({ path: info.outputPath('empty.png'), animations: 'disabled' });
    await page.reload();
    await expect(welcome).toBeVisible();
    await expect(button('会话项目')).toHaveAccessibleDescription(project.name);
    for (const example of ['列出我的项目', '哪些事需要我处理', '明天几号', '最近有哪些任务失败了']) {
      await expect(button(example)).toHaveCount(0);
    }
    await addFromMenu(page, '试试问');
    await expect(
      main.getByRole('group', { name: '试试问' }).getByRole('button', { name: '列出我的项目' }),
    ).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(button('列出我的项目')).toHaveCount(0);
    const draft = '核对当前分支的退款逻辑';
    await input.fill(draft);
    for (const [entry, title, field] of forms) {
      await button(entry).click();
      const dialog = page.getByRole('dialog', { name: title, exact: true });
      const text = dialog.getByRole('textbox', { name: field, exact: true });
      await expect(text).toHaveValue(draft);
      if (entry === '开发任务') {
        const picker = dialog.getByRole('button', { name: '项目', exact: true });
        await expect(picker).toBeDisabled();
        await expect(picker).toHaveAccessibleDescription(project.name);
      } else {
        await expect(
          dialog.getByRole('combobox', { name: entry === 'PPT' ? '项目代码' : '项目', exact: true }),
        ).toHaveValue(project.id);
      }
      await text.fill(draft + entry);
      await dialog.getByRole('button', { name: '取消' }).click();
      await expect(input).toHaveValue(draft);
      await expect(button(entry)).toBeFocused();
    }
    await checkOwner();
    await page.getByLabel('新对话', { exact: true }).click();
    await expect(main.getByRole('heading', { name: '新对话', exact: true })).toBeVisible();
    await expect(input).toHaveValue('');
    await page.goBack();
    await expect(input).toHaveValue(draft);
    await page.setViewportSize({ width: 1024, height: 700 });
    await expect(welcome).toBeInViewport();
    await page.screenshot({ path: info.outputPath('narrow.png'), animations: 'disabled' });
    await button('PPT').press('Enter');
    await expect(page.getByRole('dialog', { name: '制作 PPT' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(button('PPT')).toBeFocused();
    await expect(button('PPT')).toBeInViewport();
    await page.screenshot({ path: info.outputPath('return-focus.png'), animations: 'disabled' });
    for (const [entry, title, field] of forms.toReversed()) {
      await button(entry).click();
      const dialog = page.getByRole('dialog', { name: title, exact: true });
      await expect(dialog.getByRole('textbox', { name: field, exact: true })).toHaveValue(draft + entry);
      if (entry === '开发任务') {
        await dialog.getByRole('button', { name: '保存草稿' }).click();
        await expect(page.getByRole('complementary', { name: '任务详情' })).toContainText(draft + entry);
      } else {
        await dialog.getByRole('button', { name: '取消' }).click();
      }
    }
    await expect(welcome).toHaveCount(0);
    await checkOwner();
  });
}

test('通过加号发送示例时，仍用隔离会话的角色和工作区', async ({ page, request, ownConversation }) => {
  const project = await createProject(request, null);
  const { id, workspace } = await createDevelopment(request, project.id, 'isolated');
  ownConversation(id);
  const scripted = await request.post(`${API_BASE}/dev/fake-opencode/scripts`, {
    headers: AUTH,
    data: {
      match: { agent: 'aw-development-build', directory: workspace.directory },
      steps: [{ type: 'text', text: '已在隔离工作区处理' }],
    },
  });
  expect(scripted.ok()).toBe(true);
  await page.goto(`/?conversation=${id}`);
  await addFromMenu(page, '试试问');
  await page.getByRole('group', { name: '试试问' }).getByRole('button', { name: '列出我的项目' }).click();
  await expect(page.getByTestId('home-messages')).toContainText('已在隔离工作区处理');
  expect(new URL(page.url()).searchParams.get('conversation')).toBe(id);
  await expect(page.getByRole('heading', { name: '今天想做什么？' })).toHaveCount(0);
});

test('1A · 首次转交 Build 任务时，历史先更新也保留表单中新写的需求', async ({ page, request, ownConversation }) => {
  const project = await createProject(request, null);
  const { id } = await createDevelopment(request, project.id, 'direct');
  ownConversation(id);
  await page.goto(`/?conversation=${id}`);
  await page.getByRole('button', { name: '开发任务', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '转为任务' });
  const requirement = dialog.getByLabel('需求', { exact: true });
  const save = dialog.getByRole('button', { name: '保存草稿' });
  await requirement.fill('首笔账单 D31');
  const submitted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const url = `${API_BASE}/assistant/task-transfers`;
  await page.route(
    url,
    async (route) => {
      submitted.resolve();
      await release.promise;
      await route.continue();
    },
    { times: 1 },
  );
  const response = page.waitForResponse((r) => r.url() === url && r.request().method() === 'POST');
  try {
    await save.click();
    await submitted.promise;
    await requirement.fill('下一笔金额 D32');
  } finally {
    release.resolve();
  }
  const transfer = await response;
  expect(transfer.status()).toBe(201);
  expect(transfer.request().postDataJSON().task.requirement).toBe('首笔账单 D31');
  await expect(save).toBeEnabled();
  await expect(requirement).toHaveValue('下一笔金额 D32');
  await expect(requirement).toBeFocused();
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
});
