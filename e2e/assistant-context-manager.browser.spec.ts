import { join } from 'node:path';
import { expect, type Page } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { history, sent } from './assistant-window-sample.ts';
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
    await expect(context).toContainText('AW 上下文管理已关闭');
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

test('输入区的上下文详情区分候选与实际采用，回查原文，权限过期不再展示缓存正文', async ({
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
  const handoff = '当前核对 b72f113，保持只读，等待下一条指示。';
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
          summaryText: handoff,
          updatedAt: audit.at,
          uptoMessageId: audit.last,
        },
        messages: [
          {
            id: audit.last,
            role: 'user',
            title: '核对版本要求',
            status: 'summarized',
            sources: ['prt_test'],
            sent: false,
            tokens: 50,
            projectedTokens: 0,
            preview: '只读核对',
            length: 17,
            truncated: true,
          },
        ],
        management: {
          enabled: true,
          preference: 'control/second',
          model: 'control/second',
          applied: true,
          events: [
            { ...audit, status: 'generated', cacheRead: 372, cacheWrite: 0 },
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
  const candidate = context
    .locator('details')
    .filter({ has: page.locator('summary').filter({ hasText: '候选已生成' }) })
    .last();
  await candidate.locator('summary').first().click();
  await expect(candidate).toContainText('管理员未缓存输入 / 输出');
  await expect(candidate).toContainText('缓存读取 / 写入');
  await expect(candidate).toContainText('372 / 0');
  await expect(context).toContainText('暂无测量 / 暂无测量');
  await expect(context).toContainText('上游报告费用');
  try {
    await patchSettings(request, { 'network.offline': true });
    await expect(context).not.toContainText('上游报告费用');
    await expect(context).toContainText('372 / 0');
    await expect(context).toContainText('候选已生成');
  } finally {
    await patchSettings(request, { 'network.offline': false });
  }
  await expect(context).toContainText('上游报告费用');
  await expect(context).toContainText('未采用');
  await expect(context).toContainText('来源已变化');
  await expect(context).not.toContainText('"version"');
  await context.locator('summary').filter({ hasText: '当前交接' }).click();
  await expect(context.getByText(handoff)).toBeVisible();
  await context.locator('summary').filter({ hasText: '核对版本要求' }).click();
  const anchor = context.getByRole('button', { name: '查看原文', exact: true });
  await anchor.focus();
  await anchor.press('Enter');
  await expect(context.getByText(/版本 b72f113/)).toBeVisible();
  await expect(context.getByText('更正保持只读，版本 b72f113')).toBeVisible();
  await context.getByRole('button', { name: '收起原文' }).click();
  expired = true;
  await anchor.click();
  await expect(context).toContainText('原文已失效或无权查看');
  await expect(context).not.toContainText('版本 b72f113');
  await page.keyboard.press('Escape');
  await expect(button(page, '助手用量')).toBeFocused();
});

for (const theme of ['codex', 'dracula'] as const)
  test('K12 F4 按回执区分实际请求与新预算，明细权限与键盘 ' + theme, async ({ page, request, ownConversation }) => {
    const settings = await (await request.get(API_BASE + '/settings', { headers: AUTH })).json();
    const { id } = await (
      await request.post(API_BASE + '/assistant/conversations', { headers: AUTH, data: { title: '上下文收支' } })
    ).json();
    ownConversation(id);
    const path = '**/assistant/conversations/' + id + '/context';
    let phase = 'applied',
      revoked = false;
    await page.route(path, async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      const blocked = phase === 'blocked';
      const budget =
        phase === 'applied'
          ? sent
          : {
              ...sent,
              blocked,
              after: blocked ? 169000 : 120000,
              dialogueTokens: blocked ? 113600 : 64600,
              window: {
                ...sent.window,
                generation: 5,
                requestId: 'req_candidate',
                delivery: blocked ? 'blocked' : 'prepared',
                sentAt: null,
                margin: blocked ? 21125 : 15000,
                stepReserve: 1024,
                reason: blocked ? 'input_limit' : null,
                mode: blocked ? 'blocked' : 'degraded',
                noProgress: blocked ? 8 : 0,
                recovered: blocked,
                lastAction: 'list_files',
              },
            };
      await route.fulfill({
        response,
        json: {
          ...data,
          reconstructed: false,
          managed: true,
          model: sent.model,
          limit: sent.limit,
          measuredInput: phase === 'applied' ? 87000 : null,
          cacheRead: phase === 'applied' ? 5400 : null,
          budget,
          lastSent: sent,
          messages: [history],
          projection: [
            {
              kind: 'receipt',
              messageId: 'msg_receipt',
              partId: 'part_receipt',
              tool: 'search_orders',
              result: 'completed',
              source: !revoked,
            },
            { kind: 'summary', messageId: 'msg_reference' },
            { kind: 'protected', messageId: 'msg_user' },
            { kind: 'original', messageId: 'msg_tail' },
          ],
          management: {
            ...data.management,
            enabled: true,
            model: null,
            preference: null,
            events: [],
            applied: phase === 'applied',
            checkpoint: {
              generation: budget.window.generation,
              stage: phase,
              through: 164,
              first: 'msg_old',
              last: 'msg_receipt',
              parts: 810,
              reason: budget.window.reason,
              requestId: phase === 'applied' ? 'req_applied' : null,
              writes: 1,
              unknown: 0,
            },
          },
        },
      });
    });
    await page.route(path + '/source', async (route) => {
      if (revoked) return route.fulfill({ status: 404, json: { code: 'NOT_FOUND', message: 'Source unavailable' } });
      const { offset } = route.request().postDataJSON();
      return route.fulfill({
        json: {
          offset,
          totalLength: 1610,
          content: offset ? '授权原文末页' : '授权原文首页',
          nextOffset: offset ? null : 1600,
        },
      });
    });
    try {
      await patchSettings(request, { 'ui.theme': theme });
      await page.setViewportSize(theme === 'codex' ? { width: 1440, height: 900 } : { width: 1024, height: 700 });
      await page.goto('/?conversation=' + id);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await queueAssistantTurn(request, [{ type: 'text', text: '核对已完成' }]);
      const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
      await input.fill('核对历史');
      await input.press('ControlOrMeta+Enter');
      await expect(page.getByText('核对已完成', { exact: true })).toBeVisible();
      await input.fill('保留尚未发送的草稿');
      await button(page, '助手用量').press('Enter');
      await button(page, '查看详细上下文').press('Enter');
      const view = drawer(page);
      const refresh = async (stage: string) => {
        phase = stage;
        await view.getByRole('button', { name: '刷新', exact: true }).press('Enter');
      };
      const screenshot = async (label: string) => {
        const root = process.env.AW_ASSISTANT_HISTORY_SCREENSHOTS;
        if (root)
          await page.screenshot({ path: join(root, 'F4-' + label + '-' + theme + '.png'), animations: 'disabled' });
      };
      await expect(view.getByRole('heading', { name: '最近实际发送' })).toBeVisible();
      for (const value of [
        '87,000',
        '143,000',
        '277,406 → 80,000',
        '92,000',
        '10,000',
        '8,192',
        '77,496 → 14,400',
        '164 / 164',
        'req_applied',
        '已采用',
        '安全量',
      ])
        await expect(view).toContainText(value);
      await screenshot('applied');
      const tools = view.getByText('工具定义明细', { exact: true });
      await tools.press('Enter');
      await expect(view.getByText('其他 MCP 与动态工具', { exact: true })).toBeVisible();
      await expect(view).toContainText('111,229 → 3,000');
      await screenshot('definitions');
      await tools.press('Enter');
      const only = view.getByRole('checkbox', { name: '仅看实际发给模型' });
      await only.press('Space');
      await expect(view).not.toContainText('旧材料，仅保留在会话');
      for (const value of ['search_orders', 'msg_user', 'msg_tail', 'msg_reference'])
        await expect(view).toContainText(value);
      const source = view.getByRole('button', { name: '查看原文', exact: true });
      await source.press('Enter');
      await expect(view).toContainText('授权原文首页');
      await view.getByRole('button', { name: '下一段', exact: true }).press('Enter');
      await expect(view).toContainText('授权原文末页');
      revoked = true;
      await refresh('committed');
      await expect(view).toContainText('已准备，待下次发送采用');
      await expect(view).not.toContainText('授权原文末页');
      await expect(view).toContainText('无权查看');
      await expect(view).toContainText('未返回');
      await expect(view).toContainText('req_candidate');
      await expect(view).toContainText('req_applied');
      await expect(view).toContainText('高于回落目标 43,000');
      await expect(view).toContainText('模型交接 · 可按权限回查');
      await expect(view).toContainText('msg_old → msg_receipt');
      await expect(view).toContainText('预留 1,024');
      await refresh('building');
      await expect(view).toContainText('预备中');
      await refresh('blocked');
      await expect(view).toContainText('需处理');
      await expect(view).toContainText('17,626');
      await expect(view).toContainText('已确认写入 1 次，待核实 0 次');
      await expect(view).toContainText('list_files');
      await expect(view).toContainText('对话与工具参数');
      await view.getByRole('heading', { name: '最近实际发送' }).scrollIntoViewIfNeeded();
      await screenshot('blocked');
      await page.keyboard.press('Escape');
      await expect(button(page, '助手用量')).toBeFocused();
      await expect(input).toHaveValue('保留尚未发送的草稿');
    } finally {
      await patchSettings(request, { 'ui.theme': settings['ui.theme'] });
    }
  });
