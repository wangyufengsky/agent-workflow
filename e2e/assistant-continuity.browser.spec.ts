import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { API_PREFIX, addDays, localDateIn, OPENCODE_SESSION_AGENT, offsetAt } from '@aw/shared';
import { type APIRequestContext, expect, type Page } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import { appTool, createProject, openWorkspaceTab, patchSettings, queueAssistantTurn } from './helpers.ts';

const chats = API_BASE + '/assistant/conversations';
async function conversation(request: APIRequestContext, own: (id: string) => void, title: string, projectId?: string) {
  const response = await request.post(chats, { headers: AUTH, data: { title, projectId } });
  await expect(response).toBeOK();
  const { id } = await response.json();
  own(id);
  return id as string;
}
async function pause(request: APIRequestContext, id: string) {
  await expect(
    await request.post(chats + '/' + id + '/automation', { headers: AUTH, data: { action: 'pause', generation: 0 } }),
  ).toBeOK();
}
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

test('独立对话以稳定标识选目标，暂停时反问、补充、答复、追问、取消均留在同一往来', async ({
  page,
  request,
  ownConversation,
}) => {
  const project = await createProject(request, null);
  const source = await conversation(request, ownConversation, '兼容性核对');
  const target = await conversation(request, ownConversation, '接口决定', project.id);
  const other = await conversation(request, ownConversation, '接口决定', project.id);
  const secondary = await request.post(chats + '/' + target + '/exchange/access', {
    headers: AUTH,
    data: { projectId: project.id, targetId: other, displayName: '核对公共接口' },
  });
  await expect(secondary).toBeOK();
  const permission = (await secondary.json()).id;
  await pause(request, source);
  await pause(request, target);
  await page.setViewportSize({ width: 1440, height: 900 });
  const home = (id: string) => page.goto('/?conversation=' + id);
  await home(source);
  const composer = page.getByLabel('告诉助手，或开始任务', { exact: true });
  await composer.fill('保留当前讨论的草稿');
  await button(page, '协作').click();
  await button(page, '发起协作').click();
  await page.getByRole('dialog').getByRole('button', { name: '联系助手' }).click();
  const contact = page.getByRole('dialog', { name: '联系助手' });
  await contact.getByRole('combobox', { name: '目标项目', exact: true }).selectOption(project.id);
  await contact.getByLabel('已有对话', { exact: true }).check();
  await contact.getByRole('combobox', { name: '目标对话', exact: true }).selectOption(target);
  const onward = contact.getByRole('checkbox', { name: /核对公共接口/ });
  await contact.getByText(/允许转问/).click();
  await expect(onward).not.toBeChecked();
  await onward.check();
  await contact.getByRole('combobox', { name: '目标对话', exact: true }).selectOption(other);
  await expect(onward).toHaveCount(0);
  await contact.getByRole('combobox', { name: '目标对话', exact: true }).selectOption(target);
  await contact.getByText(/允许转问/).click();
  await expect(onward).not.toBeChecked();
  await onward.check();
  // 授权资料的数量要完整可读，不能紧跟一长串标识后从半截换行。
  const scope = contact.locator('label').filter({ hasText: '核对公共接口' });
  const count = scope.getByText('0 个文件 · 0 条消息', { exact: true });
  await expect(count).toBeVisible();
  await expect(onward).toHaveAccessibleName(/核对公共接口.*0 个文件 · 0 条消息/);
  const lines = await count.evaluate(
    (el) => el.getBoundingClientRect().height / Number.parseFloat(getComputedStyle(el).lineHeight),
  );
  expect(lines).toBeLessThanOrEqual(1.1);
  await contact.getByLabel('问题或通知', { exact: true }).fill('如何区分重复通知？');
  await contact.getByLabel('期望结果', { exact: true }).fill('只给字段');
  await contact.getByText(/自动费用限制/).click();
  const limit = contact.getByLabel('费用阈值（美元）');
  await limit.fill('-1');
  await expect(contact.getByRole('button', { name: '发起请求' })).toBeDisabled();
  await expect(contact.getByText('请输入大于零的金额')).toBeVisible();
  await limit.fill('0.05');
  try {
    await patchSettings(request, { 'network.offline': true });
    await expect(contact.getByRole('button', { name: '移除本次限制' })).toBeVisible();
    await expect(contact).not.toContainText(/费用|\$0.05/);
    await expect(contact.getByRole('button', { name: '发起请求' })).toBeDisabled();
  } finally {
    await patchSettings(request, { 'network.offline': false });
  }
  await expect(limit).toHaveValue('0.05');
  await contact.getByRole('button', { name: '发起请求' }).click();
  const detail = page.getByRole('complementary', { name: '会话往来' });
  await expect(detail).toContainText('如何区分重复通知？');
  await expect(detail).toContainText('费用阈值 $0.05');
  await expect(detail).toContainText('报告费用未知');
  try {
    await patchSettings(request, { 'network.offline': true });
    await expect(detail).not.toContainText(/费用|\$0.05/);
    await expect(detail).toContainText('如何区分重复通知？');
  } finally {
    await patchSettings(request, { 'network.offline': false });
  }
  await expect(detail).toContainText('费用阈值 $0.05');
  await expect(composer).toHaveValue('保留当前讨论的草稿');
  const items = async (id: string) =>
    (await (await request.get(chats + '/' + id + '/exchange/requests', { headers: AUTH })).json()).items;
  await detail.getByRole('button', { name: '返回协作' }).click();
  await button(page, '等待回复').click();
  const wait = page.getByRole('dialog', { name: '等待回复' });
  await wait.getByLabel('等任一答复').check();
  await wait.getByRole('button', { name: '开始等待' }).click();
  await expect(wait).toBeHidden();
  await expect(page.getByText('提前继续只使用已收到的结果，后续答复留在往来中。')).toBeVisible();
  await button(page, '现在继续').first().click();
  await expect(page.getByText('已提前继续', { exact: true })).toBeVisible();
  const access = await request.get(chats + '/' + source + '/exchange/access', { headers: AUTH });
  expect((await access.json()).items).toMatchObject([{ relayGrantIds: [permission], costLimitUsd: 0.05 }]);
  expect(await items(other)).toHaveLength(0);
  expect(await items(target)).toMatchObject([{ ownerId: source, status: 'pending' }]);
  const visit = async (id: string) => {
    await home(id);
    await page
      .getByTestId('home-messages')
      .getByRole('button', { name: /如何区分重复通知/ })
      .first()
      .click();
    await expect(detail).toBeVisible();
  };
  await visit(target);
  await detail.getByLabel('回复内容').fill('线上还是测试环境？');
  await detail.getByRole('button', { name: '反问', exact: true }).click();
  await expect(detail).toContainText('线上还是测试环境？');
  await page.getByRole('button', { name: /^待处理/ }).click();
  const inbox = page.getByRole('region', { name: '待处理' });
  await inbox.getByRole('link', { name: /等待你补充说明.*兼容性核对/ }).click();
  await expect(page).toHaveURL(new RegExp(source));
  await detail.getByLabel('补充说明').fill('只看线上');
  await detail.getByRole('button', { name: '发送补充' }).click();
  await expect(detail).toContainText('只看线上');
  await page.goto('/inbox');
  await expect(page.getByRole('heading', { name: '需要你处理' })).toBeVisible();
  await expect(page.getByRole('link', { name: /等待你补充说明.*兼容性核对/ })).toHaveCount(0);
  await visit(target);
  await detail.getByLabel('回复内容').fill('使用通知序号');
  await detail.getByRole('button', { name: '答复', exact: true }).click();
  await expect(detail).toContainText('使用通知序号');
  await visit(source);
  await detail.getByLabel('继续追问').fill('序号能否复用？');
  await detail.getByRole('button', { name: '发送追问' }).click();
  await expect(detail).toContainText('序号能否复用？');
  await detail.getByRole('button', { name: '取消请求', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '取消请求', exact: true }).click();
  await expect(detail).toContainText('已取消');
  expect(await items(source)).toMatchObject([{ status: 'cancelled' }, { status: 'answered' }]);
});
test('会话定时与全局管理共用版本，过期修改保留草稿，窄窗键盘退出', async ({ page, request, ownConversation }) => {
  // 与首次使用相同，即使同一套件的前序用例已创建项目，也以没有仓库的通用对话验证全局入口。
  await page.route(
    (url) => url.pathname === API_PREFIX + '/projects',
    (route) => (route.request().method() === 'GET' ? route.fulfill({ json: { items: [] } }) : route.fallback()),
  );
  const id = await conversation(request, ownConversation, '上线检查');
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/?conversation=' + id);
  await openWorkspaceTab(page, '定时任务');
  const panel = page.getByRole('complementary', { name: '定时任务' });
  await panel.getByRole('button', { name: '新建定时任务' }).click();
  const editor = page.getByRole('dialog');
  const name = editor.getByLabel('任务名称', { exact: true });
  await expect(editor).toHaveAccessibleDescription(/回到当前对话.*未关联项目.*上线检查.*当前时间和时区/);
  await expect(editor).not.toContainText('Git');
  await name.fill('每小时检查');
  await editor.getByLabel('执行内容', { exact: true }).fill('核对最新提交，工作区干净后停止。');
  await editor.getByRole('combobox', { name: '重复方式', exact: true }).selectOption('hours');
  await editor.getByLabel('间隔', { exact: true }).fill('3');
  await editor.getByRole('button', { name: '创建', exact: true }).click();
  await expect(editor).toBeHidden();
  await panel.getByRole('button', { name: /每小时检查/ }).click();
  await expect(editor.getByRole('button', { name: '保存', exact: true })).toBeDisabled();
  const read = async () =>
    (await (await request.get(API_BASE + '/assistant/session-rules?id=' + id, { headers: AUTH })).json()).items;
  const [rule] = await read();
  expect(rule.spec.frequency).toEqual({ kind: 'interval', minutes: 180 });
  await name.fill('本地修改保留');
  await expect(
    await request.post(chats + '/' + id + '/rules/change', {
      headers: AUTH,
      data: { clientKey: randomUUID(), ruleId: rule.id, revision: rule.revision, action: 'pause' },
    }),
  ).toBeOK();
  await expect(editor).toContainText('刷新');
  await expect(editor.getByRole('button', { name: '保存', exact: true })).toBeDisabled();
  await expect(name).toHaveValue('本地修改保留');
  await page.keyboard.press('Escape');
  await panel.getByRole('link', { name: '全部定时任务' }).click();
  await expect(page).toHaveURL(/\/schedules$/);
  await expect(page.getByRole('link', { name: '新建定时任务' })).toHaveCount(0);
  await page.reload();
  await page.getByRole('button', { name: /每小时检查/ }).click();
  await expect(editor).toHaveAccessibleDescription(/回到原对话.*未关联项目.*上线检查.*当前时间和时区/);
  await expect(editor).not.toContainText('Git');
  await name.fill('从全局修改');
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await expect(editor).toBeHidden();
  expect(await read()).toMatchObject([{ id: rule.id, title: '从全局修改', status: 'paused' }]);
  await page.getByRole('link', { name: '回到原对话' }).first().click();
  await expect(page).toHaveURL(new RegExp(id));
  await page.setViewportSize({ width: 1024, height: 700 });
  await expect(panel).toContainText('从全局修改');
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
});

test('自然语言重名提议由用户选定，切换项目清空附件，失败重试后只投递一次', async ({
  page,
  request,
  ownConversation,
}) => {
  const project = await createProject(request, null),
    other = await createProject(request, null);
  const id = await conversation(request, ownConversation, '跨项目核对');
  const target = await conversation(request, ownConversation, '支付', project.id);
  const duplicate = await conversation(request, ownConversation, '支付', project.id);
  await pause(request, target);
  await page.goto('/?conversation=' + id);
  const composer = page.getByLabel('告诉助手，或开始任务', { exact: true });
  await queueAssistantTurn(request, [
    appTool('contact_session', {
      project: project.name,
      target: '支付',
      goal: '核实测试命令',
      expected: '只给命令',
      material: '旧材料',
    }),
    { type: 'text', text: '请核对收件人。' },
  ]);
  await composer.fill('联系支付，核实测试命令');
  await composer.press('ControlOrMeta+Enter');
  const card = page.getByTestId('confirmation-card').filter({ hasText: '核对目标和材料' }).first();
  await expect(card).toContainText('请手动选择目标');
  await card.getByRole('button', { name: '核对目标和材料' }).click();
  const dialog = page.getByRole('dialog', { name: '联系助手' });
  const projectSelect = dialog.getByRole('combobox', { name: '目标项目' });
  const targetSelect = dialog.getByRole('combobox', { name: '目标对话' });
  await projectSelect.selectOption(other.id);
  await projectSelect.selectOption(project.id);
  await targetSelect.selectOption(target);
  await expect(dialog.getByLabel('问题或通知')).toHaveValue('核实测试命令');
  await expect(dialog.locator('textarea').last()).toHaveValue('');
  await dialog
    .getByText(/资料与授权/)
    .first()
    .click();
  await dialog.getByRole('checkbox', { name: 'package.json' }).check();
  await page.route('**/confirmations/*/confirm', (r) => r.abort(), { times: 1 });
  const send = dialog.getByRole('button', { name: '发起请求' });
  await send.click();
  await expect(dialog.getByRole('checkbox', { name: 'package.json' })).toBeChecked();
  const result = page.waitForResponse(
    (response) => response.url().endsWith('/confirm') && response.request().method() === 'POST',
  );
  await send.click();
  expect((await (await result).json()).result.ok).toBe(true);
  await expect(dialog).toBeHidden();
  const items = async (c: string) =>
    (await (await request.get(chats + '/' + c + '/exchange/requests', { headers: AUTH })).json()).items;
  expect(await items(duplicate)).toHaveLength(0);
  expect(await items(target)).toMatchObject([{ goal: '核实测试命令', targetId: target }]);
  const detail = page.getByRole('complementary', { name: '会话往来' });
  await detail.getByRole('button', { name: 'package.json' }).click();
  await expect(page.getByRole('dialog')).toContainText('vitest run');
});
test('助手提议的定时任务在原卡编辑后执行，单次计划能从会话删除', async ({ page, request, ownConversation }) => {
  const id = await conversation(request, ownConversation, '按时核对');
  await page.goto('/?conversation=' + id);
  const composer = page.getByLabel('告诉助手，或开始任务', { exact: true });
  await queueAssistantTurn(request, [
    appTool('manage_session_schedule', {
      action: 'create',
      spec: {
        title: '稍后检查',
        instruction: '报告时间',
        local: 'clock',
        frequency: { kind: 'once', delaySeconds: 3600 },
        changesOnly: false,
      },
    }),
    { type: 'text', text: '请确认本次检查。' },
  ]);
  await composer.fill('一小时后告诉我时间');
  await composer.press('ControlOrMeta+Enter');
  const card = page.getByTestId('confirmation-card').filter({ hasText: '核对并编辑规则' }).first();
  await expect(card).toContainText('稍后检查');
  await card.getByRole('button', { name: '核对并编辑规则' }).click();
  const editor = page.getByRole('dialog');
  await expect(editor).toHaveAccessibleDescription(/回到当前对话.*未关联项目.*按时核对.*当前时间和时区/);
  await expect(editor).not.toContainText('Git');
  await editor.getByLabel('任务名称').fill('只检查一次');
  await editor.getByRole('button', { name: '确认并执行' }).click();
  await expect(editor).toBeHidden();
  await openWorkspaceTab(page, '定时任务');
  const panel = page.getByRole('complementary', { name: '定时任务' });
  await panel.getByRole('button', { name: /只检查一次/ }).click();
  await editor.getByRole('button', { name: '删除任务' }).click();
  await page.getByRole('dialog', { name: '删除任务' }).getByRole('button', { name: '删除任务' }).click();
  await expect(panel.getByText('只检查一次')).toHaveCount(0);
});

test('项目定时说明标出结果所属对话和只读项目范围', async ({ page, request, ownConversation }) => {
  const project = await createProject(request, null);
  const id = await conversation(request, ownConversation, '分支复核', project.id);
  await page.goto('/?conversation=' + id);
  await openWorkspaceTab(page, '定时任务');
  await button(page, '新建定时任务').click();
  const editor = page.getByRole('dialog', { name: '新建定时任务' });
  await expect(editor).toHaveAccessibleDescription(/回到当前对话.*分支复核.*Git.*近期任务.*不会修改文件/);
  await expect(editor).toContainText(project.name);
  await page.keyboard.press('Escape');
  await expect(editor).toBeHidden();
});

test('短窗与长内容可用键盘完成联系或返回，定时编辑退出后恢复发起处', async ({ page, request, ownConversation }) => {
  const id = await conversation(request, ownConversation, '键盘联系');
  const project = await createProject(request, null);
  await page.setViewportSize({ width: 1024, height: 700 });
  await page.goto('/?conversation=' + id);
  const plus = button(page, '添加资料与上下文');
  await plus.focus();
  await plus.press('Enter');
  await expect(page.getByRole('menuitem', { name: '上传文件…', exact: true })).toBeFocused();
  await page.keyboard.press('End');
  await expect(page.getByRole('menuitem', { name: '发起协作', exact: true })).toBeFocused();
  await page.keyboard.press('Enter');
  await page.getByRole('dialog').getByRole('button', { name: '联系助手' }).press('Enter');
  const contact = page.getByRole('dialog', { name: '联系助手' });
  const launch = contact.getByRole('button', { name: '发起请求' });
  await contact.getByRole('combobox', { name: '目标项目', exact: true }).selectOption(project.id);
  await contact.getByLabel('问题或通知', { exact: true }).fill('在已授权范围核查。'.repeat(300));
  await contact.locator('summary').filter({ hasText: '资料与授权' }).press('Enter');
  await expect(launch).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Escape');
  await expect(plus).toBeFocused();
  await plus.press('Enter');
  await page.getByRole('menuitem', { name: '定时任务', exact: true }).press('Enter');
  await expect(page.getByRole('complementary', { name: '定时任务', exact: true })).toBeVisible();
  await openWorkspaceTab(page, '定时任务');
  const create = button(page, '新建定时任务');
  await create.press('Enter');
  const dialog = page.getByRole('dialog', { name: '新建定时任务' });
  await dialog.locator('summary').filter({ hasText: '结束条件与通知' }).press('Enter');
  await expect(dialog.getByRole('button', { name: '创建', exact: true })).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Escape');
  await expect(create).toBeFocused();
});

// 在 resize 回调里按键，覆盖 CSS 已经换栏而媒体查询还未发 change 的时间段。
async function resizeAndReturn(page: Page, width: number) {
  await page.evaluate((mac) => {
    window.addEventListener(
      'resize',
      () => {
        document.activeElement?.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'j', ctrlKey: !mac, metaKey: mac, bubbles: true, cancelable: true }),
        );
      },
      { once: true },
    );
  }, process.platform === 'darwin');
  await page.setViewportSize({ width, height: 800 });
}

test('工作台覆盖对话时焦点只能落在可见区域，还原分屏或快捷键返回后保留草稿', async ({
  page,
  request,
  ownConversation,
}) => {
  const id = await conversation(request, ownConversation, '键盘使用工作台');
  await page.setViewportSize({ width: 1024, height: 700 });
  await page.goto('/?conversation=' + id);
  const input = page.getByRole('textbox', { name: '告诉助手，或开始任务', exact: true });
  await input.fill('保留讨论草稿');
  // 浏览器异步发送 toggle，在此之前已经选中的菜单项不能被首项抢走。
  await button(page, '添加资料与上下文').evaluate(async (trigger) => {
    if (!(trigger instanceof HTMLButtonElement)) throw new Error('Missing add button');
    const menu = trigger.popoverTargetElement;
    if (!menu) throw new Error('Missing add menu');
    const toggled = new Promise<void>((resolve) => menu.addEventListener('toggle', () => resolve(), { once: true }));
    trigger.click();
    menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')[1]?.focus();
    await toggled;
  });
  await expect(page.getByRole('menuitem').nth(1)).toBeFocused();
  await page.keyboard.press('Escape');
  await button(page, '添加资料与上下文').press('Enter');
  await page.getByRole('menuitem', { name: '定时任务', exact: true }).press('Enter');
  const panel = page.getByRole('complementary', { name: '定时任务', exact: true });
  const tab = panel.getByRole('tab', { name: '定时任务', exact: true });
  await expect(tab).toBeFocused();
  await input.evaluate((el) => (el as HTMLElement).focus());
  await expect(tab).toBeFocused();
  await expect(input).toHaveValue('保留讨论草稿');
  await page.keyboard.press('Tab');
  await expect(panel.getByRole('button', { name: '关闭标签 定时任务', exact: true })).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(tab).toBeFocused();
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(input).toHaveValue('保留讨论草稿');
  const split = page.getByRole('slider', { name: '调整右栏宽度' });
  await expect(split).toBeVisible();
  await input.focus();
  await expect(input).toBeFocused();
  await page.setViewportSize({ width: 1024, height: 700 });
  await expect(tab).toBeFocused();
  await page.keyboard.press('ControlOrMeta+j');
  await expect(panel).toBeHidden();
  await expect(input).toBeFocused();
  await expect(input).toHaveValue('保留讨论草稿');
  await page.setViewportSize({ width: 1440, height: 900 });
  await button(page, '打开工作台').click();
  await expect(input).toBeVisible();
  await expect(split).toBeVisible();
  await tab.focus();
  await expect(tab).toBeFocused();
  await resizeAndReturn(page, 1024);
  await expect(panel).toBeHidden();
  await expect(input).toBeFocused();
  await button(page, '打开工作台').click();
  await expect(tab).toBeFocused();
  await resizeAndReturn(page, 1440);
  await expect(split).toBeVisible();
  await expect(panel).toBeVisible();
  await expect(input).toBeFocused();
  await expect(input).toHaveValue('保留讨论草稿');
  await panel.getByRole('button', { name: '全屏' }).click();
  await input.evaluate((el) => (el as HTMLElement).focus());
  await expect(panel.getByRole('button', { name: '还原分屏' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(input).toHaveValue('保留讨论草稿');
  await expect(tab).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(input).toBeFocused();
});

test('待核实投递可查原往来，重新核实与人工结束都不会自动重发', async ({ page, request, ownConversation }) => {
  const project = await createProject(request, null);
  const source = await conversation(request, ownConversation, '核实来源');
  const target = await conversation(request, ownConversation, '核实目标', project.id);
  await pause(request, target);
  const initial = await request.post(chats + '/' + source + '/exchange/begin', {
    headers: AUTH,
    data: {
      clientKey: randomUUID(),
      projectId: project.id,
      targetId: target,
      goal: '校验上一条核对记录',
      expected: '核对依据',
    },
  });
  await expect(initial).toBeOK();
  const { id: subjectId, createdAt } = await initial.json();
  const actions: string[] = [];
  // 给真实的往来模拟提交后丢失回执的窗口。服务端用 SQLite 故障注入单独验证同一状态。
  await page.route('**/assistant/conversations/' + target + '/exchange/requests**', async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    for (const row of body.items ?? [body]) {
      if (row.id === subjectId && !actions.includes('acknowledge')) {
        row.queued = false;
        row.status = 'processing';
        row.uncertainConversationId = target;
      }
    }
    await route.fulfill({ response, json: body });
  });
  await page.route('**/assistant/conversations/' + target + '/automation', async (route) => {
    if (route.request().method() === 'POST') {
      const { action, deliveryId, generation } = route.request().postDataJSON();
      expect([deliveryId, generation]).toEqual([73, 0]);
      actions.push(action);
    }
    const uncertain = !actions.includes('acknowledge');
    await route.fulfill({
      json: {
        paused: true,
        queued: false,
        generation: 0,
        uncertain,
        deliveries: [
          {
            id: 73,
            subjectId,
            ruleId: null,
            waitReason: null,
            originId: null,
            kind: 'incoming',
            rootId: subjectId,
            turnId: 23,
            sessionId: 'ses_test',
            messageId: 'msg_test',
            status: uncertain ? 'uncertain' : 'interrupted',
            problem: uncertain ? 'unknown_delivery' : 'closed_by_user',
            createdAt,
            updatedAt: createdAt,
          },
        ],
      },
    });
  });
  await page.goto('/?conversation=' + target);
  await button(page, '协作').click();
  const warning = page.getByText('上次发送状态无法确认，已停止自动重发。');
  await expect(warning).toBeVisible();
  await button(page, '查看相关往来').press('Enter');
  const detail = page.getByRole('complementary', { name: '会话往来' });
  await expect(detail).toContainText('校验上一条核对记录');
  await expect(detail).toContainText('发送状态待核实');
  await detail.getByRole('button', { name: '查看投递记录' }).click();
  await button(page, '重新核实').click();
  await expect.poll(() => actions.slice()).toEqual(['verify']);
  await button(page, '结束这次投递').click();
  const dialog = page.getByRole('dialog', { name: '结束这次投递' });
  await expect(dialog).toContainText('不会重发');
  await dialog.getByRole('button', { name: '结束这次投递' }).click();
  await expect(warning).toHaveCount(0);
  await button(page, '发起新请求').press('Enter');
  const contact = page.getByRole('dialog', { name: '联系助手' });
  await expect(contact).toBeVisible();
  await expect(contact.getByRole('button', { name: '发起请求' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(button(page, '发起新请求')).toBeFocused();
  expect(actions).toEqual(['verify', 'acknowledge']);
  const after = await request.get(chats + '/' + target + '/exchange/requests', { headers: AUTH });
  expect((await after.json()).items).toHaveLength(1);
});

test('沿用其他项目的授权时清空摘录，保留问题并且不自动发出', async ({ page, request, ownConversation }) => {
  const a = await createProject(request, null);
  const b = await createProject(request, null);
  const id = await conversation(request, ownConversation, '核实授权');
  const target = await conversation(request, ownConversation, '公共校验', b.id);
  const grant = await request.post(chats + '/' + id + '/exchange/access', {
    headers: AUTH,
    data: { projectId: b.id, targetId: target },
  });
  await expect(grant).toBeOK();
  await page.goto('/?conversation=' + id);
  await button(page, '协作').click();
  await button(page, '发起协作').click();
  await page.getByRole('dialog').getByRole('button', { name: '联系助手' }).click();
  const dialog = page.getByRole('dialog', { name: '联系助手' });
  await dialog.getByRole('combobox', { name: '目标项目' }).selectOption(a.id);
  await dialog.getByLabel('问题或通知').fill('确认校验方式');
  await dialog.getByText('随问题附上摘录', { exact: true }).click();
  const material = dialog.getByLabel('随请求发送');
  await material.fill('仅发给第一个项目');
  await dialog.getByRole('combobox', { name: '沿用授权' }).selectOption((await grant.json()).id);
  await expect(material).toHaveValue('');
  await expect(dialog).not.toContainText('仅发给第一个项目');
  await expect(dialog.getByLabel('问题或通知')).toHaveValue('确认校验方式');
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  expect(
    (await (await request.get(chats + '/' + target + '/exchange/requests', { headers: AUTH })).json()).items,
  ).toHaveLength(0);
});

test('确认时目标刚归档，明确失败后重新核对只向用户新选择的对话发一次', async ({ page, request, ownConversation }) => {
  const project = await createProject(request, null);
  const id = await conversation(request, ownConversation, '复核发起');
  const target = await conversation(request, ownConversation, '原收件人', project.id);
  const replacement = await conversation(request, ownConversation, '替代收件人', project.id);
  await pause(request, replacement);
  await page.goto('/?conversation=' + id);
  const composer = page.getByLabel('告诉助手，或开始任务', { exact: true });
  await queueAssistantTurn(request, [
    appTool('contact_session', {
      project: project.name,
      target: '原收件人',
      goal: '检查校验',
      expected: '说明差异',
      material: '原收件人的资料',
    }),
    { type: 'text', text: '请先确认。' },
  ]);
  await composer.fill('核对校验');
  await composer.press('ControlOrMeta+Enter');
  const card = page.getByTestId('confirmation-card').first();
  await card.getByRole('button', { name: '核对目标和材料' }).click();
  const dialog = page.getByRole('dialog', { name: '联系助手' });
  await expect(dialog.getByLabel('目标对话')).toHaveValue(target);
  const question = dialog.getByLabel('问题或通知');
  await question.fill('保留这次人工修改');
  await page.route(
    '**/confirmations/*/confirm',
    async (route) => {
      await expect(await request.patch(chats + '/' + target, { headers: AUTH, data: { archived: true } })).toBeOK();
      await route.continue();
    },
    { times: 1 },
  );
  const result = page.waitForResponse((r) => r.url().endsWith('/confirm') && r.request().method() === 'POST');
  const send = dialog.getByRole('button', { name: '发起请求' });
  await send.click();
  expect((await (await result).json()).result?.ok).toBe(false);
  const items = async (c: string) =>
    (await (await request.get(chats + '/' + c + '/exchange/requests', { headers: AUTH })).json()).items;
  expect(await items(replacement)).toHaveLength(0);
  await page.reload();
  const review = card.getByRole('button', { name: '重新核对后发起' });
  await expect(review).toBeVisible();
  await review.click();
  await expect(question).toHaveValue('保留这次人工修改');
  await expect(dialog.getByLabel('随请求发送')).toHaveValue('原收件人的资料');
  await expect(send).toBeDisabled();
  await dialog.getByLabel('目标对话').selectOption(replacement);
  await expect(dialog.getByLabel('随请求发送')).toHaveValue('');
  await send.click();
  await expect(dialog).toBeHidden();
  expect(await items(replacement)).toMatchObject([{ goal: '保留这次人工修改', targetId: replacement }]);
  // 从旧卡再次核对相同内容也只能定位到此次结果。
  await page.reload();
  await review.click();
  await dialog.getByLabel('目标对话').selectOption(replacement);
  await send.click();
  await expect(dialog).toBeHidden();
  expect(await items(replacement)).toHaveLength(1);
  expect(await items(id)).toHaveLength(1);
});

for (const theme of ['codex', 'dracula'] as const)
  test('R6 F1 F2 F3 首跑与截止、受限调查及限定检查的键盘预览 ' + theme, async ({ page, request, ownConversation }) => {
    const original = await (await request.get(API_BASE + '/settings', { headers: AUTH })).json();
    const dir = process.env.AW_ASSISTANT_HISTORY_SCREENSHOTS;
    const shot = async (name: string) => {
      if (dir) await page.screenshot({ path: join(dir, name + '-' + theme + '.png'), animations: 'disabled' });
    };
    const project = await createProject(request, null);
    await mkdir(join(project.repoPath, 'logic'));
    await writeFile(join(project.repoPath, 'logic', 'calc.ts'), 'export const field = 1;\n');
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=e2e', '-c', 'user.email=e2e@example.com', ...args], {
        cwd: project.repoPath,
      });
    git('add', 'logic');
    git('commit', '-qm', 'logic');
    const id = await conversation(request, ownConversation, '订单兼容核验');
    try {
      await patchSettings(request, { 'ui.theme': theme });
      await page.setViewportSize(theme === 'codex' ? { width: 1440, height: 920 } : { width: 1024, height: 700 });
      await page.goto('/?conversation=' + id);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      const composer = page.getByLabel('告诉助手，或开始任务', { exact: true });
      await composer.fill('保留草稿与阅读位置');
      await openWorkspaceTab(page, '定时任务');
      await button(page, '新建定时任务').press('Enter');
      const editor = page.getByRole('dialog', { name: '新建定时任务' });
      await editor.getByLabel('任务名称').fill('每日核对兼容构建');
      await editor.getByLabel('执行内容').fill('按固定编号核对测试构建，在恢复时通知我。');
      await expect(editor.getByRole('combobox', { name: '检查对象' })).toHaveAccessibleDescription(/请指定检查对象/);
      const repeat = editor.getByRole('combobox', { name: '重复方式' });
      await repeat.selectOption('daily');
      const { now, zone } = await (
        await request.get(API_BASE + '/assistant/session-rules?view=clock', { headers: AUTH })
      ).json();
      const date = localDateIn(zone)(now);
      const wall = new Date(now + offsetAt(now, zone));
      const first = addDays(date, wall.getUTCHours() >= 16 ? 1 : 0);
      await editor.getByLabel('运行时间').fill('16:00');
      await expect(editor).toContainText(first + ' 16:00:00');
      await expect(editor).toContainText(zone);
      await editor.locator('summary').filter({ hasText: '结束条件与通知' }).press('Enter');
      const end = editor.getByLabel('结束时间', { exact: true });
      await end.fill(first + 'T12:00');
      const save = editor.getByRole('button', { name: '创建', exact: true });
      await expect(save).toBeDisabled();
      await expect(end).toHaveAttribute('aria-invalid', 'true');
      await expect(end).toHaveAccessibleDescription(/晚于首次执行/);
      const limit = editor.getByRole('spinbutton', { name: '最多执行次数' });
      const aligned = async () => {
        const [a, b] = await Promise.all([end.boundingBox(), limit.boundingBox()]);
        if (!a || !b) throw new Error('Missing schedule controls');
        expect(Math.abs(a.y - b.y)).toBeLessThanOrEqual(1);
      };
      await aligned();
      await expect(editor.getByRole('alert').filter({ hasText: '晚于首次执行' })).toBeInViewport({ ratio: 1 });
      await shot('F3-calendar');
      await end.fill(first + 'T16:00');
      await expect(save).toBeDisabled();
      await end.fill(first + 'T16:00:01');
      await expect(save).toBeEnabled();
      await aligned();
      await repeat.selectOption('weekly');
      await expect(editor).toContainText('草稿首次执行');
      await repeat.selectOption('daily');
      await editor.getByRole('combobox', { name: '检查对象' }).selectOption('build');
      await expect(editor).not.toContainText('仅凭时间和项目概况无法核实');
      await editor.getByLabel('对象编号').fill('build-73');
      await expect(save).toBeDisabled();
      await editor.getByLabel('只读检查地址').fill('https://build.example.invalid/runs/73');
      await expect(save).toBeEnabled();
      await page.keyboard.press('Escape');
      await expect(editor).toBeHidden();
      await button(page, '跟进一次任务').click();
      const follow = page.getByRole('dialog', { name: '跟进一次任务' });
      await follow.getByLabel('执行内容').fill('检查本次测试构建，成功后保存结果。');
      await follow.getByLabel('对象编号').fill('build-73');
      await follow.getByLabel('只读检查地址').fill('https://build.example.invalid/runs/73');
      await follow.getByLabel(/保存一份 JSON/).check();
      await expect(follow.getByRole('button', { name: '授权并开始检查' })).toBeEnabled();
      await shot('F2-bounds');
      await page.keyboard.press('Escape');
      await expect(follow).toBeHidden();
      if (theme === 'dracula') {
        await page.keyboard.press('ControlOrMeta+j');
        await expect(page.getByRole('complementary', { name: '定时任务', exact: true })).toBeHidden();
      }
      await button(page, '添加资料与上下文').click();
      await page.getByRole('menuitem', { name: '发起协作' }).click();
      await page.getByRole('dialog').getByRole('button', { name: '联系助手' }).click();
      const contact = page.getByRole('dialog', { name: '联系助手' });
      await contact.getByRole('combobox', { name: '目标项目', exact: true }).selectOption(project.id);
      await contact.getByLabel('问题或通知', { exact: true }).fill('核实旧版本的订单号字段，并附上行号。');
      await contact.locator('summary').filter({ hasText: '资料与授权' }).press('Enter');
      await contact.getByRole('radio', { name: '在授权目录内调查' }).check();
      const send = contact.getByRole('button', { name: '发起请求' });
      await expect(send).toBeDisabled();
      await contact.getByRole('checkbox', { name: '允许读取 logic' }).check();
      await expect(send).toBeDisabled();
      await contact.getByRole('checkbox', { name: '允许带回 logic' }).check();
      await expect(send).toBeEnabled();
      await expect(contact).toContainText('允许调查并带回 · logic');
      await shot('F1-scope');
      await page.keyboard.press('Escape');
      await expect(composer).toHaveValue('保留草稿与阅读位置');
    } finally {
      await patchSettings(request, { 'ui.theme': original['ui.theme'] });
    }
  });

for (const theme of ['codex', 'dracula'] as const)
  test(
    'R-E R-H 核对目标，时区冲突保留待确认与草稿，按新预览提交 ' + theme,
    async ({ page, request, ownConversation }) => {
      const original = await (await request.get(API_BASE + '/settings', { headers: AUTH })).json();
      const id = await conversation(request, ownConversation, '网关排查');
      const url = 'https://sample.example.invalid/payments/health';
      const endpoint = API_BASE + '/assistant/session-rules?view=clock';
      const actual = await (await request.get(endpoint, { headers: AUTH })).json();
      const staleZone = actual.zone === 'Asia/Tokyo' ? 'America/New_York' : 'Asia/Tokyo';
      let stale = true;
      await page.route('**/assistant/session-rules?view=clock', async (r) => {
        const response = await r.fetch();
        const data = await response.json();
        await r.fulfill({ response, json: { ...data, zone: stale ? staleZone : data.zone } });
      });
      const approved: string[] = [];
      await page.route('**/confirmations/*/confirm', async (r) => {
        approved.push(r.request().postDataJSON().expectedZone);
        stale = false;
        await r.continue();
      });
      const dir = process.env.AW_ASSISTANT_HISTORY_SCREENSHOTS;
      const shot = async (name: string) => {
        if (dir) await page.screenshot({ path: join(dir, name + '-' + theme + '.png'), animations: 'disabled' });
      };
      try {
        await patchSettings(request, { 'ui.theme': theme });
        await page.setViewportSize(theme === 'codex' ? { width: 1280, height: 880 } : { width: 1024, height: 700 });
        await page.goto('/?conversation=' + id);
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        const composer = page.getByLabel('告诉助手，或开始任务', { exact: true });
        await queueAssistantTurn(request, [
          appTool('manage_session_schedule', {
            action: 'create',
            spec: {
              title: '支付网关检查',
              instruction: '核对授权的网关',
              changesOnly: true,
              frequency: { kind: 'daily', time: '15:00' },
              stopWhen: '首次 HTTP 503 就通知并停止',
              check: { kind: 'service', id: 'payments', url },
            },
          }),
          { type: 'text', text: '请核对目标。' },
        ]);
        await composer.fill('每天检查网关');
        await composer.press('ControlOrMeta+Enter');
        const card = page.getByTestId('confirmation-card').filter({ hasText: '核对并编辑规则' }).first();
        await expect(card).toContainText(url);
        await expect(card).toContainText('payments');
        await expect(card).toContainText('GET');
        await expect(card).toContainText(staleZone);
        await expect(card).toContainText('15:00:00');
        await shot('RH-card');
        const direct = theme === 'codex';
        const editor = page.getByRole('dialog');
        const confirm = direct
          ? card.getByRole('button', { name: '确认', exact: true })
          : editor.getByRole('button', { name: '确认并执行' });
        if (!direct) {
          await card.getByRole('button', { name: '核对并编辑规则' }).press('Enter');
          await editor.getByLabel('任务名称').fill('重试保留的修改');
          const stop = editor.getByLabel('满足以下条件时停止');
          await stop.fill('连续两次 HTTP 503');
          await expect(confirm).toBeDisabled();
          await expect(stop).toHaveAccessibleDescription(/一次检查/);
          await stop.fill('HTTP 503');
        }
        const response = () =>
          page.waitForResponse((r) => r.url().endsWith('/confirm') && r.request().method() === 'POST');
        const rejected = response();
        await confirm.press('Enter');
        expect((await rejected).status()).toBe(409);
        expect(approved).toEqual([staleZone]);
        const container = direct ? card : editor;
        await expect(container).toContainText(actual.zone);
        if (!direct) {
          await expect(editor.getByLabel('任务名称')).toHaveValue('重试保留的修改');
          await expect(editor.getByLabel('只读检查地址')).toHaveValue(url);
          await expect(confirm).toBeDisabled();
          await editor.getByRole('button', { name: '使用新时区' }).press('Enter');
        }
        await shot('RH-recheck');
        const accepted = response();
        await confirm.press('Enter');
        expect((await (await accepted).json()).result.ok).toBe(true);
        expect(approved).toEqual([staleZone, actual.zone]);
        await expect(editor).toBeHidden();
        const rules = await (
          await request.get(API_BASE + '/assistant/session-rules?id=' + id, { headers: AUTH })
        ).json();
        expect(rules.items).toMatchObject([
          { title: direct ? '支付网关检查' : '重试保留的修改', zone: actual.zone, spec: { check: { url } } },
        ]);
      } finally {
        await patchSettings(request, { 'ui.theme': original['ui.theme'] });
      }
    },
  );

for (const theme of ['codex', 'dracula'] as const)
  test('S4 未绑定对象的回执从实际检查打开历史，重载保留原结论 ' + theme, async ({ page, request, ownConversation }) => {
    const original = await (await request.get(API_BASE + '/settings', { headers: AUTH })).json();
    const id = await conversation(request, ownConversation, '支付服务监测');
    const change = async (data: Record<string, unknown>) => {
      const response = await request.post(chats + '/' + id + '/rules/change', {
        headers: AUTH,
        data: { clientKey: randomUUID(), ...data },
      });
      await expect(response).toBeOK();
      return response.json();
    };
    const spec = {
      title: '支付网关',
      instruction: '核实服务可用性并报告当前时间',
      changesOnly: true,
      frequency: { kind: 'interval', minutes: 60 },
    };
    const rule = await change({ action: 'create', spec });
    try {
      await patchSettings(request, { 'ui.theme': theme });
      await page.setViewportSize({ width: theme === 'codex' ? 1100 : 920, height: 720 });
      await page.goto('/?conversation=' + id);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await expect(
        await request.post(API_BASE + '/dev/fake-opencode/scripts', {
          headers: AUTH,
          data: { match: { agent: OPENCODE_SESSION_AGENT }, steps: [{ type: 'text', text: '服务已恢复 HTTP 200' }] },
        }),
      ).toBeOK();
      await change({ action: 'run', ruleId: rule.id, revision: rule.revision });
      const result = page.getByText('请在任务设置中绑定指定的检查对象。', { exact: true });
      await expect(result).toBeVisible();
      const state = await request.get(API_BASE + '/assistant/session-rules?id=' + id + '&ruleId=' + rule.id, {
        headers: AUTH,
      });
      const [item] = (await state.json()).items;
      expect(item).toMatchObject({ status: 'paused', latest: { status: 'blocked' } });
      await change({
        action: 'edit',
        ruleId: rule.id,
        revision: item.revision,
        spec: { ...spec, title: '修订后的任务' },
      });
      await page.reload();
      await expect(result).toBeVisible();
      await expect(page.getByText('手动试跑 · 支付网关 · 需要处理', { exact: true })).toBeVisible();
      await expect(page.getByText(/服务已恢复|HTTP 200/)).toHaveCount(0);
      const history = button(page, '运行记录').first();
      await history.focus();
      expect(await result.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      const dir = process.env.AW_ASSISTANT_HISTORY_SCREENSHOTS;
      if (dir) await page.screenshot({ path: join(dir, 'S4-observation-' + theme + '.png'), animations: 'disabled' });
      await history.press('Enter');
      await expect(page.getByText(/缺少检查目标/).last()).toBeVisible();
      await expect(page.getByText(/缺少检查目标/)).toHaveCount(2);
    } finally {
      await patchSettings(request, { 'ui.theme': original['ui.theme'] });
    }
  });

for (const [theme, count] of [
  ['codex', 0],
  ['dracula', 40],
] as const)
  test('R5 恢复卡按目标预览，键盘确认与版本变化 ' + theme, async ({ page, request, ownConversation }) => {
    const original = await (await request.get(API_BASE + '/settings', { headers: AUTH })).json();
    const id = await conversation(request, ownConversation, '服务监测');
    const url = 'https://sample.example.invalid/payments/health';
    const change = async (args: Record<string, unknown>) => {
      const response = await request.post(chats + '/' + id + '/rules/change', {
        headers: AUTH,
        data: { clientKey: randomUUID(), ...args },
      });
      await expect(response).toBeOK();
      return response.json();
    };
    const spec = {
      title: '支付服务检查',
      instruction: '只检查授权的测试服务',
      frequency: { kind: 'daily', time: '15:00' },
      changesOnly: true,
      stopWhen: 'HTTP 503',
      check: { kind: 'service', id: 'payments', url },
    };
    const created = await change({ action: 'create', spec });
    const paused = await change({ action: 'pause', ruleId: created.id, revision: created.revision });
    for (let i = 0; i < count; i++)
      await change({
        action: 'create',
        spec: {
          title: '定时提醒 ' + i,
          instruction: '查看时间',
          local: 'clock',
          frequency: { kind: 'interval', minutes: 300 },
          changesOnly: true,
        },
      });
    try {
      await patchSettings(request, { 'ui.theme': theme });
      await page.setViewportSize({ width: count ? 960 : 1280, height: 800 });
      await page.goto('/?conversation=' + id);
      const composer = page.getByLabel('告诉助手，或开始任务', { exact: true });
      await queueAssistantTurn(request, [
        appTool('manage_session_schedule', { action: 'resume', ruleId: paused.id, revision: paused.revision }),
        { type: 'text', text: '请核对目标。' },
      ]);
      await composer.fill('恢复最早的规则');
      await composer.press('ControlOrMeta+Enter');
      const card = page.getByTestId('confirmation-card').filter({ hasText: '恢复定时任务' }).first();
      const confirm = card.getByRole('button', { name: '确认', exact: true });
      await expect(confirm).toBeEnabled();
      await expect(card).toContainText(url);
      await expect(card).toContainText('GET');
      await expect(card).toContainText(paused.zone);
      await expect(card).toContainText('恢复后首次执行');
      await expect(card).toContainText('15:00:00');
      expect(await card.evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(1);
      await confirm.focus();
      const dir = process.env.AW_ASSISTANT_HISTORY_SCREENSHOTS;
      if (dir) await card.screenshot({ path: join(dir, 'R5-preview-' + theme + '.png'), animations: 'disabled' });
      if (count) {
        await change({
          action: 'edit',
          ruleId: paused.id,
          revision: paused.revision,
          spec: { ...spec, title: '版本已变更' },
        });
        await expect(card).toContainText('版本已变更');
        await expect(confirm).toBeDisabled();
      } else {
        const outcome = page.waitForResponse((r) => r.url().endsWith('/confirm') && r.request().method() === 'POST');
        await confirm.press('Enter');
        expect((await (await outcome).json()).result.output.status).toBe('active');
      }
    } finally {
      await patchSettings(request, { 'ui.theme': original['ui.theme'] });
    }
  });

test('R-F 普通任务的等待条展示对象、次数和截止，取消后不再唤醒', async ({ page, request, ownConversation }) => {
  const project = await createProject(request, null);
  const id = await conversation(request, ownConversation, '项目复查', project.id);
  const target = randomUUID();
  await page.setViewportSize({ width: 1220, height: 820 });
  await page.goto('/?conversation=' + id);
  await queueAssistantTurn(request, [
    appTool('wait_for_sessions', {
      mode: 'time',
      delaySeconds: 900,
      onWake: 'check',
      taskId: target,
      maxChecks: 2,
      reason: '等待项目进度',
      resumeInstruction: '到点读取这项任务的状态',
    }),
    { type: 'text', text: '已登记等待。' },
  ]);
  const composer = page.getByLabel('告诉助手，或开始任务', { exact: true });
  await composer.fill('等15分钟后再看本项目的任务 ' + target + ' 是否完成，未完成再等15分钟，最多两次。');
  await composer.press('ControlOrMeta+Enter');
  await expect(page.getByRole('button', { name: '现在继续', exact: true })).toBeVisible();
  await openWorkspaceTab(page, '定时任务');
  const panel = page.getByRole('complementary', { name: '定时任务', exact: true });
  await expect(panel).toContainText(target);
  await expect(panel).toContainText('等待首次检查');
  await expect(panel).toContainText('已检查 0 / 2 次');
  await expect(panel).toContainText('第 1 次检查');
  await expect(panel).toContainText('提前检查也会计入次数');
  await expect(panel).not.toContainText('迟到答复');
  const dir = process.env.AW_ASSISTANT_HISTORY_SCREENSHOTS;
  if (dir) await page.screenshot({ path: join(dir, 'RF-project-wait.png'), animations: 'disabled' });
  await panel.getByRole('button', { name: '取消等待', exact: true }).press('Enter');
  await expect(panel.getByRole('button', { name: '取消等待', exact: true })).toBeHidden();
  await expect(page.getByRole('button', { name: '现在继续', exact: true })).toBeHidden();
});
