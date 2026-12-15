import { expect, type Page } from '@playwright/test';

// 仅用于模拟渲染状态。真实请求体、估算与用量的配对另由 opencode.window.oc 核验。
export const sent = {
  model: 'control/primary',
  before: 277406,
  after: 88000,
  limit: 230000,
  systemTokens: 3600,
  toolTokens: 14400,
  dialogueTokens: 32600,
  toolOutputTokens: 28000,
  summaryTokens: 7000,
  mediaTokens: 2048,
  externalTokens: 0,
  otherTokens: 352,
  outputReserve: 8192,
  cacheRead: 0,
  bytesPerToken: 3,
  calibrated: false,
  overBudgetWarning: false,
  blocked: false,
  window: {
    requestId: 'req_applied',
    intent: 'intent',
    step: 'msg_step',
    generation: 4,
    first: 'msg_old',
    last: 'msg_receipt',
    tail: 'msg_tail',
    covered: 164,
    eligible: 164,
    parts: 810,
    scanned: 33,
    beforeMargin: 34676,
    margin: 11000,
    target: 103500,
    band: 'emergency',
    bytes: 264000,
    toolDigest: 'a'.repeat(64),
    toolCount: 36,
    toolCountBefore: 258,
    toolTokensBefore: 77496,
    toolGroups: {
      before: {
        native: { count: 10, bytes: 9000, largest: 1600 },
        aw: { count: 148, bytes: 112000, largest: 7800 },
        other: { count: 100, bytes: 111229, largest: 4300 },
      },
      after: {
        native: { count: 10, bytes: 9000, largest: 1600 },
        aw: { count: 25, bytes: 31163, largest: 3400 },
        other: { count: 1, bytes: 3000, largest: 3000 },
      },
    },
    mode: 'rebuilt',
    reason: null,
    recall: true,
    attempts: 2,
    noProgress: 0,
    recovered: false,
    writes: 1,
    delivery: 'sent',
    sentAt: Date.UTC(2026, 10, 24, 10, 42),
  },
};
export const history = {
  id: 'msg_old',
  role: 'assistant',
  title: '旧材料，仅保留在会话',
  status: 'summarized',
  sent: false,
  tokens: 9988,
  projectedTokens: 0,
  preview: '旧材料',
  length: 3,
  truncated: false,
};

export async function longDrawer(page: Page, capture?: () => Promise<void>) {
  const path = '**/assistant/conversations/*/context';
  const rows = Array.from({ length: 180 }, (_, i) => ({
    ...history,
    id: 'msg_' + i,
    title: '历史记录 ' + (i + 1),
    preview: '历史材料。'.repeat(90),
  }));
  const handler: Parameters<Page['route']>[1] = async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      json: {
        ...(await response.json()),
        managed: true,
        reconstructed: false,
        model: sent.model,
        limit: sent.limit,
        measuredInput: 87000,
        cacheRead: 5400,
        budget: sent,
        lastSent: sent,
        messages: rows,
        projection: [
          { kind: 'protected', messageId: 'msg_user' },
          { kind: 'receipt', messageId: 'msg_receipt', tool: 'read', result: 'completed' },
        ],
      },
    });
  };
  await page.route(path, handler);
  const usage = page.getByRole('button', { name: '助手用量', exact: true }).first();
  const view = page.getByRole('dialog', { name: '上下文详情', exact: true });
  const main = page.getByRole('main');
  try {
    await usage.press('Enter');
    await page.getByRole('button', { name: '查看详细上下文', exact: true }).first().press('Enter');
    await expect(view.getByRole('heading', { name: '最近实际发送' })).toBeVisible();
    await capture?.();
    const last = view.locator('summary').filter({ hasText: '历史记录 180' });
    await last.press('Enter');
    await expect(last).toBeInViewport();
    const open = await main.evaluate((el) => ({ difference: el.scrollHeight - el.clientHeight, top: el.scrollTop }));
    expect(Math.max(open.difference, open.top)).toBeLessThanOrEqual(1);
    await view.getByRole('checkbox', { name: '仅看实际发给模型' }).press('Space');
    await expect(view).not.toContainText('历史记录 180');
    await expect(view).toContainText('msg_receipt');
    await page.keyboard.press('Escape');
    await expect(usage).toBeFocused();
    const closed = await main.evaluate((el) => ({ difference: el.scrollHeight - el.clientHeight, top: el.scrollTop }));
    expect(Math.max(closed.difference, closed.top)).toBeLessThanOrEqual(1);
    return { open, closed, rows: rows.length };
  } finally {
    await page.unroute(path, handler);
  }
}
