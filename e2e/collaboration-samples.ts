import { expect, type Locator, type Page } from '@playwright/test';

export const file = 'refund.cjs';
export const initial = 'module.exports = false;';
export const updated = 'module.exports = true;';
export const inquiry = '退款开关的初始值是什么？';
export const followUp = '哪个文件定义了开关？';
export const subject = '退款流程说明';
export const amended = '部分退款的处理';
export const summary = '部分退款也使用相同开关。';

export function answer(another: boolean) {
  return {
    answer: another ? '开关在 refund.cjs 中定义 [1]。' : '默认值为 false [1]。',
    citations: [{ type: 'file', path: file, start_line: 1, end_line: 1 }],
  };
}

export const outline = {
  title: subject,
  understanding: { audience: '团队同事', duration: '约 5 分钟', assumptions: [] },
  slides: [
    { layout: 'cover', title: subject, points: ['开关设置'] },
    { layout: 'bullets', title: '范围', points: ['全额退款'] },
  ],
};

export const firstPage = { page: 1, content: { layout: 'cover', title: subject, subtitle: '开关设置' }, notes: '开场' };
export const secondPage = {
  page: 2,
  content: { layout: 'bullets', title: '范围', bullets: ['全额退款'] },
  notes: '先确认范围',
};

// 让服务端正常收件并广播，只把客户端收到响应的时间留给本次用户操作决定。
export async function holdReply(page: Page, url: string) {
  const received = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(
    url,
    async (route) => {
      const result = await route.fetch();
      received.resolve();
      await release.promise;
      await route.fulfill({ response: result });
    },
    { times: 1 },
  );
  return { received: received.promise, release: release.resolve };
}

export async function openBeside(container: Locator) {
  await container.getByRole('button', { name: '更多工作操作', exact: true }).click();
  await container.getByRole('button', { name: '在旁边看', exact: true }).click();
}

export async function citeAndAsk(panel: Locator, close: 'keyboard' | 'button') {
  const turns = panel.getByTestId('knowledge-turn');
  await expect(turns).toHaveCount(1);
  await expect(turns).toContainText(['默认值为 false']);
  await turns.getByRole('button', { name: '引用 1' }).click();
  const lines = panel.getByTestId('citation-lines');
  await expect(lines).toContainText(initial);
  if (close === 'keyboard') await lines.press('Escape');
  else await panel.getByRole('button', { name: '关闭原文' }).click();
  await expect(lines).toHaveCount(0);
  const input = panel.getByLabel('向项目提问');
  await input.fill(followUp);
  await input.press('Enter');
  await expect(turns).toHaveCount(2);
  await expect(turns.last()).toContainText('开关在 refund.cjs 中定义');
}

export async function editSlide(panel: Locator) {
  await panel.getByRole('button', { name: '下一页' }).click();
  await expect(panel.getByTestId('slide-canvas')).toContainText('全额退款');
  await expect(panel.getByLabel('标题', { exact: true })).toBeHidden();
  await panel.getByText('编辑这一页', { exact: true }).click();
  await panel.getByLabel('标题', { exact: true }).fill(amended);
  await panel.getByLabel('摘要（每行一条）').fill(summary);
}

export async function expectDraft(panel: Locator) {
  await expect(panel).toContainText('第 2 页，共 2 页');
  await expect(panel.getByLabel('标题', { exact: true })).toHaveValue(amended);
  await expect(panel.getByLabel('摘要（每行一条）')).toHaveValue(summary);
  await expect(panel.getByTestId('slide-canvas')).toContainText(amended);
  await expect(panel.getByTestId('slide-canvas')).toContainText(summary);
}
