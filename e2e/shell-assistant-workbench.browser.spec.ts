import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import { createProject, MIN_WINDOW, patchSettings, queueAssistantTurn } from './helpers.ts';

test('会话栏按项目切换，保留草稿与审批，搜索定位后改名、归档、恢复和删除', async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await patchSettings(request, { 'ui.theme': 'codex' });
  const a = await createProject(request, null);
  const b = await createProject(request, null);
  await page.goto('/');
  const rail = page.getByRole('complementary', { name: '项目与会话' });
  const input = page.getByLabel('告诉助手，或开始任务');
  const stream = page.getByTestId('home-messages');
  const model = page.getByLabel('对话模型', { exact: true });
  const width = page.getByRole('slider', { name: '调整会话栏宽度' });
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
  await expect(rail.getByLabel('管理对话 · 核对入账日')).toHaveCount(0);
  await page.getByRole('button', { name: /^待处理/ }).click();
  await page.getByRole('region', { name: '待处理' }).getByRole('link', { name: '核对入账日' }).click();
  await expect(stream.getByLabel('助手请求权限')).toBeVisible();
  await expect(file).toBeVisible();
  await expect(input).toHaveValue('未提交的第一份草稿');
  await expect(model).toHaveValue('opencode/fake-model');
  await expect(page.getByLabel('思考强度')).toHaveValue('deep');
  await stream.getByRole('button', { name: '拒绝', exact: true }).click();
  await page.keyboard.press('ControlOrMeta+k');
  const search = page.getByRole('dialog').getByRole('combobox');
  await search.fill('第二个项目可见');
  await page.getByRole('option', { name: /仅第二个项目可见/ }).click();
  await expect(stream.locator('[data-kind="text"]:focus')).toContainText('仅第二个项目可见的答案');
  await expect(input).toHaveValue('未提交的第二份草稿');
  await expect(model).toHaveValue('opencode/fake-model-2');
  await page.getByRole('button', { name: '停止', exact: true }).click();
  await expect(page.getByRole('button', { name: '停止', exact: true })).toHaveCount(0);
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
  await expect(menu).toHaveCount(0);
  await page.reload();
  await expect(width).toHaveValue(String(before + 16));
  await page.getByRole('button', { name: '更多', exact: true }).click();
  await page.getByRole('button', { name: '已归档', exact: true }).click();
  const archive = page.getByRole('dialog', { name: '已归档' });
  await expect(archive.getByLabel('管理对话 · 核对入账日')).toBeVisible();
  await archive.getByLabel('管理对话 · 结算方案').click();
  await archive.getByRole('button', { name: '恢复对话' }).click();
  await expect(archive.getByLabel('管理对话 · 结算方案')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(rail.getByRole('heading', { name: '置顶' })).toBeVisible();
  await menu.click();
  await rail.getByRole('button', { name: '删除这个对话', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '删除这个对话' }).click();
  await expect(rail.getByText('结算方案')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '新对话' })).toBeVisible();
  await page.setViewportSize({ width: 1024, height: 700 });
  await page.getByRole('button', { name: '打开侧栏' }).click();
  await expect(rail).toBeVisible();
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
  await page.keyboard.press('ControlOrMeta+k');
  const search = page.getByRole('dialog').getByRole('combobox');
  await search.fill('合成历史第1轮答案');
  const hit = page.getByRole('option', { name: /合成历史第1轮答案/ });
  await expect(hit).toBeVisible();
  await search.fill('不匹配的检索词xyz');
  await search.press('Enter');
  await expect(page.getByRole('dialog')).toContainText('没有匹配的结果');
  await search.fill('合成历史第1轮答案');
  await hit.click();
  const first = stream.getByText('合成历史第1轮答案', { exact: true });
  await expect(first).toBeInViewport();
  await rail.getByRole('button', { name: '会话乙', exact: true }).click();
  await expect(stream).toContainText('会话乙的回复');
  await rail.getByRole('button', { name: '追问第1轮', exact: true }).click();
  await expect(first).toBeInViewport();
});

test('会话切换时附件仍在上传，前进、后退和设置返回均恢复对应草稿及按行引用', async ({ page, request }) => {
  const project = await createProject(request, null);
  await writeFile(join(project.repoPath, '说明.md'), '前一行\n只核对第二行\n后一行\n');
  const created = await request.post(API_BASE + '/assistant/development/conversations', {
    headers: AUTH,
    data: { projectId: project.id, kind: 'direct', agentId: 'plan' },
  });
  expect(created.ok()).toBe(true);
  const { id }: { id: string } = await created.json();
  const upload = Promise.withResolvers<void>();
  const received = Promise.withResolvers<void>();
  await page.route(API_BASE + '/attachments', async (route) => {
    const response = await route.fetch();
    received.resolve();
    await upload.promise;
    await route.fulfill({ response });
  });
  try {
    await page.goto('/?conversation=' + id);
    const editor = page.getByLabel('告诉助手，或开始任务');
    const file = page.getByRole('button', { name: '查看 补充材料.txt', exact: true });
    const line = page.getByRole('button', { name: '移除引用 说明.md:2-2', exact: true });
    await editor.fill('解释内容 @说明.md:2');
    await page.getByRole('option', { name: '说明.md' }).click();
    await expect(line).toBeVisible();
    await page.locator('input[type="file"]').setInputFiles({
      name: '补充材料.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('备注'),
    });
    await received.promise;
    await page.getByRole('button', { name: '新建独立对话' }).click();
    await expect(editor).toHaveValue('');
    await editor.fill('独立草稿');
    const finished = page.waitForResponse(API_BASE + '/attachments');
    upload.resolve();
    expect((await finished).ok()).toBe(true);
    const restored = async () => {
      await expect(editor).toHaveValue('解释内容 ');
      await expect(file).toBeVisible();
      await expect(line).toBeVisible();
    };
    await page.goBack();
    await restored();
    await page.goForward();
    await expect(editor).toHaveValue('独立草稿');
    await expect(file).toHaveCount(0);
    await expect(line).toHaveCount(0);
    await page.goBack();
    await restored();
    await page.keyboard.press('ControlOrMeta+,');
    await page.getByRole('button', { name: '返回对话' }).click();
    await restored();
    const queued = await request.post(API_BASE + '/dev/fake-opencode/scripts', {
      headers: AUTH,
      data: { match: { directory: project.repoPath }, steps: [{ type: 'text', text: '已核对第二行和附件。' }] },
    });
    expect(queued.ok()).toBe(true);
    const sent = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/' + id + '/messages'));
    await editor.press('Enter');
    const data = (await sent).postDataJSON();
    expect(data.attachmentIds).toHaveLength(1);
    expect(data.workspaceFiles).toMatchObject([{ path: '说明.md', lines: { from: 2, to: 2 } }]);
    await expect(line).toHaveCount(0);
    await expect(page.getByTestId('home-messages')).toContainText('已核对第二行和附件。');
    await expect(page.getByTestId('home-messages').getByRole('button', { name: /说明.md:2-2/ })).toBeVisible();
  } finally {
    upload.resolve();
    expect((await request.delete(API_BASE + '/assistant/conversations/' + id, { headers: AUTH })).ok()).toBeTruthy();
  }
});

test('会话标题按可用空间展示，长标题在窄窗和侧栏可查看全名', async ({ page, request }) => {
  await patchSettings(request, { 'ui.theme': 'codex' });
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
  await expect(page.getByRole('button', { name: '打开侧栏' })).toBeVisible();
  await expectTitleBefore('分屏浏览网页');
  await page.keyboard.press('ControlOrMeta+,');
  await expect(page).toHaveURL(/settings/);
  await expect(page.getByRole('main').getByRole('heading', { name: '设置', exact: true })).toBeVisible();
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
  await expect(
    page
      .getByRole('complementary', { name: '项目与会话' })
      .getByRole('button', { name: '单独研究第二个方案', exact: true }),
  ).toBeVisible();
  await expect(messages).toContainText('方案一和方案二');
  await expect(messages).not.toContainText('只在主线讨论');
  await button('返回分支起点').click();
  await expect(messages).toContainText('只在主线讨论');
  await expect(answer.locator('[data-source-seq]')).toBeFocused();
});
