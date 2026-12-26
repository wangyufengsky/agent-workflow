import { join } from 'node:path';
import { expect, type Locator } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { createProject, deferredAppTool, patchSettings, queueAssistantTurn } from './helpers.ts';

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
