import { expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import { createProject, queueAssistantTurn } from './helpers.ts';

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
  for (const [entry, title, field] of [
    ['开发任务', '转为任务', '需求'],
    ['知识问答', '知识问答', '向项目提问'],
    ['PPT', '制作 PPT', '这份 PPT 讲什么'],
  ] as const) {
    await button(entry).click();
    const dialog = page.getByRole('dialog', { name: title, exact: true });
    await expect(dialog.getByRole('textbox', { name: field, exact: true })).toHaveValue(draft);
    await dialog.getByRole('button', { name: '取消' }).click();
    await expect(input).toHaveValue(draft);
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
