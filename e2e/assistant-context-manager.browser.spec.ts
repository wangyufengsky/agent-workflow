import { expect, type Page } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import { createProject, openWorkspaceTab, patchSettings, queueAssistantTurn } from './helpers.ts';

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const drawer = (page: Page) => page.getByRole('dialog', { name: '上下文详情' });
test('设置跟随与指定，关闭后保留偏好，工作区仍可手动原生压缩，详情区分未测和成功', async ({
  page,
  request,
  ownConversation,
}) => {
  await createProject(request, null);
  const settings = await (await request.get(API_BASE + '/settings', { headers: AUTH })).json();
  const changed = () => page.waitForResponse((r) => r.url().endsWith('/settings') && r.request().method() === 'PATCH');
  const open = async () => {
    await page.goto('/settings');
    await expect(page.getByText('AI', { exact: true })).toBeVisible();
  };
  try {
    await patchSettings(request, {
      'ai.contextEngine': true,
      'ai.contextSummaryModel': null,
      'ai.defaultModel': 'opencode/fake-model',
    });
    await open();
    const manager = page.getByRole('combobox', { name: '上下文管理员' });
    const engine = page.getByRole('switch', { name: '启用上下文引擎' });
    await expect(manager.locator('option:checked')).toHaveText('跟随当前对话模型');
    const selected = changed();
    await manager.selectOption('opencode/fake-model-2');
    expect((await selected).ok()).toBe(true);
    const disabled = changed();
    await engine.click();
    expect((await disabled).ok()).toBe(true);
    await open();
    await expect(manager).toHaveValue('opencode/fake-model-2');
    await expect(manager).toBeDisabled();
    const { id } = await (
      await request.post(API_BASE + '/assistant/conversations', { headers: AUTH, data: { title: '核对上下文' } })
    ).json();
    ownConversation(id);
    await page.goto('/?conversation=' + id);
    await openWorkspaceTab(page, '上下文');
    const compact = button(page, '压缩上下文');
    await expect(compact).toBeDisabled();
    await expect(page.getByText('发送第一条消息后可手动压缩。')).toBeVisible();
    await queueAssistantTurn(request, [{ type: 'text', text: '核对记录已准备。' }]);
    const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
    await input.fill('只做核对');
    await input.press('ControlOrMeta+Enter');
    await expect(compact).toBeEnabled();
    await compact.click();
    await expect(page.getByText('压缩已完成，原消息仍可查看。')).toBeVisible();
    await button(page, '查看上下文明细').click();
    const context = drawer(page);
    await expect(context.getByRole('heading', { name: '本次续接' })).toBeVisible();
    await expect(context.getByRole('heading', { name: '最近压缩' })).toBeVisible();
    await expect(context).toContainText('暂无测量');
    await expect(context).toContainText('后台摘要已关闭');
    await context.locator('summary').filter({ hasText: '原生压缩' }).first().click();
    await expect(context).toContainText('手动压缩');
    await expect(context).toContainText('opencode/fake-model');
    await page.keyboard.press('Escape');
    await expect(button(page, '查看上下文明细')).toBeFocused();
  } finally {
    await patchSettings(request, {
      'ai.contextEngine': settings['ai.contextEngine'],
      'ai.contextSummaryModel': settings['ai.contextSummaryModel'],
      'ai.defaultModel': settings['ai.defaultModel'],
    });
  }
});

test('输入区的上下文详情区分候选与实际采用，核对锚点，权限过期不再展示缓存正文', async ({
  page,
  request,
  ownConversation,
}) => {
  await createProject(request, null);
  const { id } = await (
    await request.post(API_BASE + '/assistant/conversations', { headers: AUTH, data: { title: '复核摘要' } })
  ).json();
  ownConversation(id);
  const path = '**/assistant/conversations/' + id + '/context';
  let expired = false;
  const ref = { kind: 'constraint', messageId: 'msg_test', partId: 'prt_test', quote: '保持只读', offset: 2 };
  const audit = {
    model: 'control/second',
    at: Date.UTC(2026, 1, 1),
    reason: null,
    first: 'msg_first',
    last: 'msg_test',
    elapsedMs: 1240,
    before: null,
    after: null,
    inputTokens: 1200,
    outputTokens: 230,
    cost: null,
  };
  await page.route(path, async (route) => {
    const response = await route.fetch();
    const actual = await response.json();
    await route.fulfill({
      response,
      json: {
        ...actual,
        managed: true,
        summary: {
          summaryText: JSON.stringify({ version: 1, items: [ref] }),
          updatedAt: audit.at,
          uptoMessageId: ref.messageId,
        },
        management: {
          enabled: true,
          preference: 'control/second',
          model: 'control/second',
          applied: true,
          legacy: false,
          references: [ref],
          events: [
            { ...audit, status: 'generated' },
            { ...audit, status: 'applied', at: audit.at - 100, before: 35000, after: 27500 },
            { ...audit, status: 'rejected', at: audit.at - 200, reason: 'not_smaller' },
            { ...audit, status: 'invalidated', at: audit.at - 300, reason: 'source_changed' },
          ],
        },
      },
    });
  });
  await page.route(path + '/source', async (route) => {
    expect(route.request().postDataJSON()).toMatchObject({ messageId: 'msg_test', partId: 'prt_test' });
    if (expired) return route.fulfill({ status: 404, json: { code: 'NOT_FOUND', message: 'Source unavailable' } });
    await route.fulfill({
      json: { content: '更正保持只读，版本 b72f113', offset: 0, totalLength: 17, nextOffset: null },
    });
  });
  await page.goto('/?conversation=' + id);
  await queueAssistantTurn(request, [{ type: 'text', text: '示例核对结束' }]);
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  await input.fill('只做分析');
  await input.press('ControlOrMeta+Enter');
  await expect(page.getByText('示例核对结束', { exact: true })).toBeVisible();
  await button(page, '助手用量').click();
  await button(page, '查看详细上下文').click();
  const context = drawer(page);
  await expect(context).toContainText('已应用');
  await expect(context).toContainText('候选已生成');
  await expect(context).toContainText('上游报告费用');
  try {
    await patchSettings(request, { 'network.offline': true });
    await expect(context).not.toContainText('上游报告费用');
    await expect(context).toContainText('候选已生成');
  } finally {
    await patchSettings(request, { 'network.offline': false });
  }
  await expect(context).toContainText('上游报告费用');
  await expect(context).toContainText('未采用');
  await expect(context).toContainText('来源已变化');
  await expect(context).not.toContainText('"version"');
  const anchor = context.getByRole('button', { name: '查看原文', exact: true });
  await anchor.focus();
  await anchor.press('Enter');
  await expect(context.getByText(/版本 b72f113/)).toBeVisible();
  await expect(context.locator('mark')).toHaveText('保持只读');
  await context.getByRole('button', { name: '收起原文' }).click();
  expired = true;
  await anchor.click();
  await expect(context).toContainText('原文已失效或无权查看');
  await expect(context).not.toContainText('版本 b72f113');
  await page.keyboard.press('Escape');
  await expect(button(page, '助手用量')).toBeFocused();
});
