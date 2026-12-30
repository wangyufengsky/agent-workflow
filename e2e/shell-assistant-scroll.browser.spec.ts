import { join } from 'node:path';
import { expect, type Locator } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { createProject, deferredAppTool, patchSettings, queueAssistantTurn } from './helpers.ts';

test('长提问默认折叠，复制保留全文，展开阅读和收起都留在原消息', async ({ page, request }, info) => {
  const plan = 'https://example.test/plan';
  const link = 'https://example.test/release-notes';
  const question = [
    '请帮我复核周五的版本发布计划，按优先级列出遗漏项。',
    '',
    '一、发布范围',
    '这次只更新搜索结果页和筛选面板，保留用户已有的筛选条件。',
    `分批开放的时间安排见 ${plan}`,
    '',
    '二、上线前检查',
    '1. 验证从历史记录打开的链接仍能定位到原结果。',
    '2. 检查小窗口、分屏和不同字号下的布局。',
    '3. 对比浅色与深色主题中的文字、图标和焦点状态。',
    '',
    '三、发布节奏',
    '周四下午完成验收，周五上午十点开始发布。',
    '值班同事负责观察错误率和响应时间，每半小时记录一次。',
    '',
    '四、交付要求',
    '请把建议分为以下几类，保留每项的负责人和完成时间。',
    '1. 发布前必须完成的检查',
    '2. 可以和发布同步推进的工作',
    '3. 可以放到下一个版本的改进',
    '',
    ...Array.from({ length: 36 }, (_, i) => `记录 ${i + 1} · 搜索和筛选回归`),
    link,
  ].join('\n');
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await queueAssistantTurn(request, [{ type: 'text', text: '建议优先补齐回退条件和验收负责人。' }]);
  await page.goto('/?assistant=true');
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  await input.fill(question);
  await input.press('Enter');
  const stream = page.getByTestId('home-messages');
  await expect(stream).toContainText('建议优先补齐回退条件和验收负责人。');
  const bubble = stream.getByTestId('assistant-user-message');
  const more = bubble.getByRole('button', { name: '显示更多', exact: true });
  const less = bubble.getByRole('button', { name: '收起', exact: true });
  const lastLink = bubble.getByRole('link', { name: link });
  await expect(more).toHaveAttribute('aria-expanded', 'false');
  await expect(lastLink).not.toBeInViewport();
  const displayedLines = () =>
    bubble
      .getByRole('paragraph')
      .evaluate((el) => Math.round(el.clientHeight / Number.parseFloat(getComputedStyle(el).lineHeight)));
  expect(await displayedLines()).toBe(20);
  for (const theme of ['codex', 'default']) {
    await patchSettings(request, { 'ui.theme': theme });
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await page.screenshot({ path: info.outputPath(`user-message-${theme}.png`), animations: 'disabled' });
  }
  await bubble.hover();
  await stream.getByRole('button', { name: '复制消息', exact: true }).first().click();
  await expect
    .poll(() => page.evaluate(async () => (await navigator.clipboard.readText()).replaceAll('\r\n', '\n')))
    .toBe(question);
  await more.press('Shift+Tab');
  await expect(bubble.getByRole('link', { name: plan })).toBeFocused();
  await more.press('Enter');
  await expect(less).toHaveAttribute('aria-expanded', 'true');
  await expect(stream.getByRole('button', { name: /回到最新/ })).toBeVisible();
  await less.scrollIntoViewIfNeeded();
  await expect(lastLink).toBeInViewport();
  await less.click();
  await expect(more).toBeInViewport();
  expect(await displayedLines()).toBe(20);
  await page.setViewportSize({ width: 1024, height: 700 });
  await page.reload();
  await expect(more).toBeVisible();
  const feed = stream.locator('[data-history]');
  await expect
    .poll(() => feed.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight))
    .toBeLessThanOrEqual(1);
});

test('提问正好二十行时完整显示，工作台挤窄正文后才折叠，助手回复不受影响', async ({ page, request }) => {
  const question = Array.from(
    { length: 20 },
    (_, i) => `第 ${i + 1} 项，核对从历史记录重新打开搜索结果时，所选的筛选条件和列表位置是否一致。`,
  ).join('\n');
  await page.setViewportSize({ width: 1320, height: 880 });
  await queueAssistantTurn(request, [{ type: 'text', text: `${'已完成核对。\n\n'.repeat(24)}检查结束。` }]);
  await page.goto('/?assistant=true');
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  await input.fill(question);
  await input.press('Enter');
  const stream = page.getByTestId('home-messages');
  const more = stream.getByRole('button', { name: '显示更多', exact: true });
  await expect(stream).toContainText('检查结束。');
  await expect(more).toHaveCount(0);
  await page.getByRole('button', { name: '浏览文件', exact: true }).click();
  const divider = page.getByRole('slider', { name: '调整右栏宽度' });
  await divider.press('End');
  await expect(stream.getByTestId('assistant-user-message').getByRole('button', { name: '显示更多' })).toBeVisible();
  await expect(more).toHaveCount(1);
  await divider.press('Home');
  await expect(more).toHaveCount(0);
});

async function checkLayout(stream: Locator, input: Locator) {
  const outer = await stream.evaluate((element) => {
    const sizes = [];
    for (let box: Element | null = element; box; box = box.parentElement) {
      sizes.push({ tag: box.tagName, height: box.clientHeight, content: box.scrollHeight, top: box.scrollTop });
    }
    return sizes;
  });
  for (const box of outer) {
    expect(box.content, JSON.stringify(box)).toBeLessThanOrEqual(box.height + 1);
    expect(box.top).toBe(0);
  }
  await expect(input).toBeInViewport({ ratio: 1 });
  const offset = await input.evaluate((el) => window.innerHeight - el.getBoundingClientRect().bottom);
  expect(offset).toBeLessThan(160);
  return offset;
}

for (const charts of [0, 6]) {
  test(`长历史（${charts} 张图）仅消息区滚动，输入框留在视口底部`, async ({ page, request }) => {
    const theme = charts ? 'codex' : 'default';
    await patchSettings(request, { 'ui.theme': theme });
    const project = await createProject(request, null);
    await queueAssistantTurn(request, [
      { type: 'text', text: '各组完成情况如下。\n\n'.repeat(70) },
      ...Array.from({ length: charts }, (_, i) =>
        deferredAppTool('show_chart', {
          type: 'bar',
          title: `第 ${i + 1} 组进度`,
          categories: ['已完成', '待处理'],
          series: [{ name: '任务数', values: [i + 1, 6 - i] }],
        }),
      ),
      { type: 'text', text: '全部统计完毕。' },
    ]);
    await page.goto(`/?projectId=${project.id}`);
    const input = page.getByRole('textbox', { name: '告诉助手，或开始任务' });
    await input.fill('统计各组进度');
    await input.press('ControlOrMeta+Enter');
    const stream = page.getByTestId('home-messages');
    await expect(stream).toContainText('全部统计完毕。');
    await page.reload();
    const latest = stream.getByText('全部统计完毕。', { exact: true });
    await expect(latest).toBeInViewport();
    await expect(stream.getByRole('table', { name: '图表数据' })).toHaveCount(charts);
    const bottom = await checkLayout(stream, input);
    const previews = process.env.AW_ASSISTANT_HISTORY_SCREENSHOTS;
    if (previews) await page.screenshot({ path: join(previews, `scroll-${theme}.png`), animations: 'disabled' });
    await stream.getByTestId('assistant-user-message').scrollIntoViewIfNeeded();
    await expect(latest).not.toBeInViewport();
    expect(await checkLayout(stream, input)).toBe(bottom);
    if (charts) await page.setViewportSize({ width: 1024, height: 700 });
    const back = stream.getByRole('button', { name: /回到最新/ });
    await expect(back).toBeVisible();
    const feed = stream.locator('[data-history]');
    await expect(feed).toBeVisible();
    const edge = await feed.evaluate((element) => element.getBoundingClientRect().bottom);
    expect(await back.evaluate((element) => element.getBoundingClientRect().top)).toBeGreaterThanOrEqual(edge);
    if (previews) await page.screenshot({ path: join(previews, `review-${theme}.png`), animations: 'disabled' });
    await back.click();
    await expect(back).toHaveCount(0);
    await expect(latest).toBeInViewport();
    expect(await feed.evaluate((element) => element.getBoundingClientRect().bottom)).toBe(edge);

    // 手动滚回末尾和接近末尾时，按钮消失不能把指针下的内容推开。
    await stream.getByTestId('assistant-user-message').scrollIntoViewIfNeeded();
    await expect(back).toBeVisible();
    const reading = await latest.evaluate(
      (item, gap) => {
        const box = item.closest('[data-history]');
        if (!box) throw new Error('Missing scrollable history');
        box.scrollTop = box.scrollHeight - box.clientHeight - gap;
        return item.getBoundingClientRect().top;
      },
      charts ? 24 : 0,
    );
    await expect(back).toHaveCount(0);
    const restored = await latest.evaluate((item) => item.getBoundingClientRect().top);
    expect(Math.abs(restored - reading)).toBeLessThan(2);
    await expect(latest).toBeInViewport();
    expect(await checkLayout(stream, input)).toBe(bottom);
  });
}
