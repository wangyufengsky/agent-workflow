import { expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { createProject, MIN_WINDOW, patchSettings, queueAssistantTurn } from './helpers.ts';

test('会话栏按项目切换，保留草稿与审批，搜索定位后改名、归档、恢复和删除', async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await patchSettings(request, { 'ui.mode': 'simple', 'ui.theme': 'codex' });
  const a = await createProject(request, null);
  const b = await createProject(request, null);
  await page.goto('/');
  const rail = page.getByRole('complementary', { name: '项目与会话' });
  const input = page.getByLabel('告诉助手，或开始任务');
  const stream = page.getByTestId('home-messages');
  const model = page.getByLabel('对话模型', { exact: true });
  const width = rail.getByRole('slider', { name: '调整会话栏宽度' });
  const before = Number(await width.inputValue());
  await width.press('ArrowRight');
  await expect(width).toHaveValue(String(before + 16));
  await rail.getByRole('button', { name: `在${a.name}中新建对话`, exact: true }).click();
  await expect(page.getByRole('button', { name: '会话项目' })).toHaveAccessibleDescription(a.name);
  await model.selectOption('opencode/fake-model');
  await page.getByLabel('思考强度').selectOption('deep');
  await queueAssistantTurn(request, [
    { type: 'permission', permission: 'bash', patterns: ['echo synthetic'] },
    { type: 'text', text: '第一个对话处理完毕' },
  ]);
  await input.fill('核对入账日');
  await input.press('ControlOrMeta+Enter');
  await expect(stream.getByLabel('助手请求权限')).toBeVisible();
  await input.fill('未提交的第一份草稿');
  const file = page.getByRole('button', { name: '查看 第一个项目.txt' });
  await page
    .locator('input[type="file"]')
    .setInputFiles({ name: '第一个项目.txt', mimeType: 'text/plain', buffer: Buffer.from('备注') });
  await expect(file).toBeVisible();
  await rail.getByRole('button', { name: `在${b.name}中新建对话`, exact: true }).click();
  await expect(input).toHaveValue('');
  await expect(file).toHaveCount(0);
  await expect(page.getByRole('button', { name: '会话项目' })).toHaveAccessibleDescription(b.name);
  await model.selectOption('opencode/fake-model-2');
  await queueAssistantTurn(request, [{ type: 'text', text: '仅第二个项目可见的答案' }, { type: 'hang' }]);
  await input.fill('核对到账日');
  await input.press('ControlOrMeta+Enter');
  await expect(stream).toContainText('仅第二个项目可见的答案');
  await expect(stream.getByLabel('助手请求权限')).toHaveCount(0);
  await input.fill('未提交的第二份草稿');
  await rail.getByLabel('管理对话 · 核对入账日').click();
  await rail.getByRole('button', { name: '归档对话', exact: true }).click();
  await expect(rail.getByText(/^归档 ·/)).toBeVisible();
  await page.getByRole('button', { name: /^需要你处理/ }).click();
  await page.getByRole('dialog', { name: '需要你处理' }).getByRole('link', { name: '核对入账日' }).click();
  await expect(page.getByRole('dialog', { name: '需要你处理' })).toHaveCount(0);
  await expect(file).toBeVisible();
  await expect(input).toHaveValue('未提交的第一份草稿');
  await expect(model).toHaveValue('opencode/fake-model');
  await expect(page.getByLabel('思考强度')).toHaveValue('deep');
  await stream.getByRole('button', { name: '拒绝', exact: true }).click();
  const search = rail.getByRole('searchbox');
  await search.fill('第二个项目可见');
  await rail.getByRole('button', { name: /仅第二个项目可见/ }).click();
  await expect(stream.locator('[data-kind="text"]:focus')).toContainText('仅第二个项目可见的答案');
  await expect(input).toHaveValue('未提交的第二份草稿');
  await expect(model).toHaveValue('opencode/fake-model-2');
  await page.getByRole('button', { name: '停止', exact: true }).click();
  await expect(page.getByRole('button', { name: '停止', exact: true })).toHaveCount(0);
  await search.clear();
  await rail.getByLabel('管理对话 · 核对到账日').click();
  await rail.getByRole('button', { name: '重命名对话', exact: true }).click();
  await page.getByRole('dialog').getByRole('textbox').fill('结算方案');
  await page.getByRole('dialog').getByText('保存').click();
  const menu = rail.getByLabel('管理对话 · 结算方案');
  await menu.click();
  await rail.getByRole('button', { name: '置顶对话', exact: true }).click();
  await expect(rail.getByRole('heading', { name: '置顶' })).toBeVisible();
  await menu.click();
  await rail.getByRole('button', { name: '归档对话', exact: true }).click();
  await expect(rail.getByText(/^归档 · 2/)).toBeVisible();
  await page.reload();
  await expect(width).toHaveValue(String(before + 16));
  await rail.getByText(/^归档 ·/).click();
  await menu.click();
  await rail.getByRole('button', { name: '恢复对话', exact: true }).click();
  await expect(rail.getByRole('heading', { name: '置顶' })).toBeVisible();
  await menu.click();
  await rail.getByRole('button', { name: '删除这个对话', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '删除这个对话' }).click();
  await expect(rail.getByText('结算方案')).toHaveCount(0);
  await page.setViewportSize({ width: 1024, height: 700 });
  await page.getByRole('button', { name: '显示项目与会话' }).click();
  await expect(page.getByRole('dialog', { name: '项目与会话' }).getByRole('searchbox')).toBeVisible();
});

test('搜索定位到更早一页，切换会话后保留旧消息的阅读位置', async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 800 });
  await createProject(request, null);
  await page.goto('/');
  const rail = page.getByRole('complementary', { name: '项目与会话' });
  const input = page.getByLabel('告诉助手，或开始任务');
  const stream = page.getByTestId('home-messages');
  async function ask(question: string, answer: string) {
    await queueAssistantTurn(request, [{ type: 'text', text: answer }]);
    await input.fill(question);
    await input.press('ControlOrMeta+Enter');
    await expect(stream).toContainText(answer);
    await expect(page.getByRole('button', { name: '停止', exact: true })).toHaveCount(0);
  }
  await ask('会话乙', '会话乙的回复');
  await rail.getByRole('button', { name: '新建独立对话' }).click();
  for (let index = 1; index <= 10; index++) await ask(`追问第${index}轮`, `合成历史第${index}轮答案`);
  await rail.getByRole('button', { name: '会话乙', exact: true }).click();
  await expect(stream).toContainText('会话乙的回复');
  const search = rail.getByRole('searchbox');
  await search.fill('合成历史第1轮答案');
  await rail.getByRole('button', { name: /合成历史第1轮答案/ }).click();
  const first = stream.getByText('合成历史第1轮答案', { exact: true });
  await expect(first).toBeInViewport();
  await search.clear();
  await rail.getByRole('button', { name: '会话乙', exact: true }).click();
  await expect(stream).toContainText('会话乙的回复');
  await rail.getByRole('button', { name: '追问第1轮', exact: true }).click();
  await expect(first).toBeInViewport();
});

test('会话标题按可用空间展示，长标题在窄窗和侧栏可查看全名', async ({ page, request }) => {
  await patchSettings(request, { 'ui.mode': 'simple', 'ui.theme': 'codex' });
  await createProject(request, null);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  const title = '梳理发版前的验证步骤';
  const long = '梳理发版前的验证步骤并核对订单支付、重试、对账和跨日清算的异常场景';
  const input = page.getByLabel('告诉助手，或开始任务');
  await queueAssistantTurn(request, [{ type: 'text', text: '已整理完成。' }]);
  await input.fill(title);
  await input.press('ControlOrMeta+Enter');
  await expect(page.getByTestId('home-messages')).toContainText('已整理完成。');
  const toggle = page.getByRole('button', { name: '切换对话' });
  const label = toggle.getByText(title, { exact: true });
  await expect(label).toBeVisible();
  expect(await label.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  await page.getByLabel(`管理对话 · ${title}`).click();
  await page.getByRole('button', { name: '重命名对话', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox').fill(long);
  await dialog.getByText('保存').click();
  async function expectTitleBefore(name: string) {
    await expect(toggle).toHaveAttribute('title', long);
    const action = page.getByRole('button', { name, exact: true });
    await expect(action).toBeVisible();
    const edges = await toggle.or(action).evaluateAll(([label, button]) => {
      if (!label || !button) throw new Error('Missing title or action');
      return {
        title: label.getAttribute('title'),
        right: label.getBoundingClientRect().right,
        left: button.getBoundingClientRect().left,
      };
    });
    expect(edges.title).toBe(long);
    expect(edges.right).toBeLessThanOrEqual(edges.left);
  }
  await expectTitleBefore('分屏浏览网页');
  await page.setViewportSize(MIN_WINDOW);
  // 视窗尺寸先变化，两侧栏响应媒体查询收起后，标题与操作才回到同一行。
  await expect(page.getByRole('button', { name: '显示项目与会话' })).toBeVisible();
  await expect(page.getByRole('button', { name: '展开工作概览' })).toBeVisible();
  await expectTitleBefore('分屏浏览网页');
  await page.getByRole('link', { name: '设置', exact: true }).click();
  await page.keyboard.press('ControlOrMeta+j');
  await expectTitleBefore('新对话');
});

test('从指定回复创建分支，保留截止点并可返回原消息', async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await createProject(request, null);
  await page.goto('/');
  const input = page.getByLabel('告诉助手，或开始任务');
  const messages = page.getByTestId('home-messages');
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await button('新建独立对话').click();
  for (const [question, text] of [
    ['列出两个方案', '方案一和方案二'],
    ['先选第一个', '只在主线讨论'],
  ] as const) {
    await queueAssistantTurn(request, [{ type: 'text', text }]);
    await input.fill(question);
    await input.press('ControlOrMeta+Enter');
    await expect(messages).toContainText(text);
  }
  const answer = messages.locator('[data-message-key]').filter({ hasText: '方案一和方案二' });
  await answer.hover();
  await answer.getByRole('button', { name: '从这里分支' }).click();
  await page.getByLabel('分支对话名称').fill('单独研究第二个方案');
  await button('创建分支').click();
  await expect(button('返回分支起点')).toBeVisible();
  await expect(messages).toContainText('方案一和方案二');
  await expect(messages).not.toContainText('只在主线讨论');
  await button('返回分支起点').click();
  await expect(messages).toContainText('只在主线讨论');
  await expect(answer.locator('[data-source-seq]')).toBeFocused();
});
