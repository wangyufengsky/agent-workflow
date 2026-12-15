import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { longDrawer } from './assistant-window-sample.ts';
import { answer, file, initial, inquiry } from './collaboration-samples.ts';
import { appTool, createProject, queueAssistantTurn, queueResearchTurn } from './helpers.ts';

test('长会话里的图表不会让整页滚到输入框下方的空白处', async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const project = await createProject(request, null);
  await queueAssistantTurn(request, [
    { type: 'text', text: '已经核对了订单的处理记录。\n\n'.repeat(64) },
    appTool('show_chart', {
      type: 'pie',
      title: '订单统计',
      categories: ['已处理', '待处理'],
      series: [{ name: '数量', values: [5, 2] }],
    }),
    { type: 'text', text: '还有两笔待处理。' },
  ]);
  await page.goto(`/?projectId=${project.id}`);
  const input = page.getByRole('textbox', { name: '告诉助手，或开始任务' });
  await input.fill('核对订单，画出处理状态分布');
  await input.press('ControlOrMeta+Enter');
  const history = page.getByTestId('home-messages');
  await expect(history).toContainText('还有两笔待处理。');
  await page.reload();
  await expect(history.getByRole('table', { name: '图表数据' })).toContainText('待处理2');
  const main = page.getByRole('main');
  const displacement = await main.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
    return el.scrollTop;
  });
  expect(displacement).toBeLessThanOrEqual(1);
  await expect(input).toBeInViewport();
  const tail = history.getByText('还有两笔待处理。');
  await expect(tail).toBeInViewport();
  await page.setViewportSize({ width: 1024, height: 700 });
  await expect(tail).toBeInViewport();
  const feed = history.getByText('已经核对了订单的处理记录。', { exact: true }).first();
  await feed.scrollIntoViewIfNeeded();
  const latest = page.getByRole('button', { name: /回到最新/ });
  await expect(latest).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(feed).toBeInViewport();
  await input.fill('保留阅读草稿');
  await feed.scrollIntoViewIfNeeded();
  const stats = await longDrawer(page);
  const report = process.env.AW_ASSISTANT_HISTORY_SCREENSHOTS;
  if (report) mkdirSync(report, { recursive: true });
  if (report)
    writeFileSync(
      join(report, 'browser-long.json'),
      JSON.stringify({ ...stats, displacement, input: await input.boundingBox() }),
    );
  await expect(input).toHaveValue('保留阅读草稿');
  await expect(feed).toBeInViewport();
  await expect(tail).not.toBeInViewport();
  await latest.click();
  await expect(tail).toBeInViewport();
});

test('知识问答分屏时长历史只在消息区滚动，折叠绘图过程后两个输入框均可用', async ({ page, request }) => {
  const project = await createProject(request, null);
  writeFileSync(join(project.repoPath, file), initial);
  await page.setViewportSize({ width: 1600, height: 1050 });
  await page.goto(`/?assistantProjectId=${project.id}`);
  const input = page.getByRole('textbox', { name: '告诉助手，或开始任务' });
  const history = page.getByTestId('home-messages');
  const check = async () => {
    await expect(input).toBeInViewport();
    expect(
      await history.evaluate((el) =>
        Array.from(el.querySelectorAll('*')).some(
          (node) =>
            ['auto', 'scroll'].includes(getComputedStyle(node).overflowY) &&
            node.scrollHeight - node.clientHeight > 1000,
        ),
      ),
    ).toBe(true);
    expect(await page.getByRole('main').evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
  };
  await queueAssistantTurn(request, [{ type: 'text', text: `${'未绘图的核对记录。\n\n'.repeat(370)}已核对。` }]);
  await input.fill('先核对');
  await input.press('ControlOrMeta+Enter');
  await expect(history).toContainText('已核对。');
  await check();
  await queueAssistantTurn(request, [
    appTool('show_chart', {
      type: 'pie',
      title: '退款状态',
      categories: ['完成', '处理中'],
      series: [{ name: '数量', values: [4, 1] }],
    }),
    { type: 'text', text: '退款统计完成。' },
  ]);
  await input.fill('绘图');
  await input.press('ControlOrMeta+Enter');
  await expect(history.getByText('退款统计完成。')).toBeInViewport();
  await page.reload();
  const processRow = history.locator('summary').filter({ hasText: '绘图过程' });
  await processRow.click();
  await processRow.click();
  await page.getByRole('button', { name: '添加资料与上下文', exact: true }).click();
  await page.getByRole('menuitem', { name: '发起协作' }).click();
  await page.getByRole('dialog', { name: '发起协作' }).getByRole('button', { name: '知识问答', exact: true }).click();
  const form = page.getByRole('dialog', { name: '知识问答' });
  await form.getByLabel('向项目提问').fill(inquiry);
  await queueResearchTurn(request, project, [{ type: 'callTool', name: 'submit_answer', args: answer(false) }]);
  await queueAssistantTurn(request, [{ type: 'text', text: '问答已回传。' }]);
  await form.getByRole('button', { name: '发送', exact: true }).click();
  const panel = page.getByRole('complementary', { name: '知识问答' });
  await expect(panel.getByLabel('向项目提问')).toBeInViewport();
  await expect(history).toContainText('问答已回传。');
  await check();
  const previews = process.env.AW_ASSISTANT_HISTORY_SCREENSHOTS;
  const second = panel.getByLabel('向项目提问');
  await input.fill('主会话草稿');
  await second.fill('分屏追问草稿');
  const stats = await longDrawer(page, async () => {
    if (previews) await page.screenshot({ path: join(previews, 'assistant-split-detail.png'), animations: 'disabled' });
  });
  await check();
  await expect(input).toHaveValue('主会话草稿');
  await expect(second).toBeInViewport();
  await expect(second).toHaveValue('分屏追问草稿');
  await expect(history.getByRole('table', { name: '图表数据' })).toContainText('处理中1');
  if (previews)
    writeFileSync(
      join(previews, 'browser-split.json'),
      JSON.stringify({
        ...stats,
        primary: await input.boundingBox(),
        secondary: await second.boundingBox(),
        viewport: page.viewportSize(),
      }),
    );
  if (previews) await page.screenshot({ path: join(previews, 'assistant-split.png'), animations: 'disabled' });
});
