import { CacheMissReason, type CacheSummary, type ContextDetailDTO, type InsightsSummaryDTO } from '@aw/shared';
import { expect, type Page } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { createProject, openWorkspaceTab, patchSettings, queueAssistantTurn } from './helpers.ts';
import { inspectPage } from './walkthrough.ts';

/** 输入时用量浮层保持打开。点击停止会触发关闭，退场动画期间仍可见，应以原生打开状态判断。 */
async function openUsage(page: Page) {
  const usage = page.getByRole('dialog', { name: '助手用量' }).and(page.locator(':popover-open'));
  if (!(await usage.isVisible())) await page.getByRole('button', { name: '助手用量', exact: true }).click();
  await expect(usage).toBeVisible();
  return usage;
}

test('主页、侧栏与桌宠共享真实用量；未报告与实际零值分别显示', async ({ page, request }, testInfo) => {
  await createProject(request, null);
  // 这条用量用例验证原生发送记录；受管抽屉由真实 OpenCode 测试验证。
  await patchSettings(request, { 'ui.theme': 'codex', 'ai.contextEngine': false });
  await queueAssistantTurn(request, [
    { type: 'usage', input: 37, output: 11 },
    { type: 'text', text: '本轮用量已记录。' },
  ]);
  await page.goto('/');
  const homeInput = page.getByLabel('告诉助手，或开始任务');
  await homeInput.fill('请记录这一轮');
  await homeInput.press('ControlOrMeta+Enter');
  let usage = await openUsage(page);
  await expect(usage).toContainText('已完成');
  await expect(usage).toContainText('输入 37 · 输出 11 tokens');
  await expect(usage).toContainText('会话累计已报告 48 tokens');
  await expect(usage).toContainText('此前未知');
  await expect(usage).toContainText('时限 60 分钟（不含权限等待）');

  await usage.getByRole('button', { name: '查看详细上下文' }).click();
  const context = page.getByRole('dialog', { name: '上下文详情' });
  await expect(context.getByRole('heading', { name: '会话消息' })).toBeVisible();
  await context.getByText('工具定义估算', { exact: true }).click();
  const tools = context.locator('details').filter({ hasText: '工具定义估算' });
  await expect(tools).toContainText(/应用 MCP · [1-9][\d,]* 项/);
  await expect(tools).toContainText('原生工具0 字节');
  await expect(tools).toContainText('外部 MCP未计量');
  const viewport = page.viewportSize();
  for (const [theme, width, height] of [
    ['codex', 1440, 900],
    ['default', 1024, 768],
  ] as const) {
    await patchSettings(request, { 'ui.theme': theme });
    await page.setViewportSize({ width, height });
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    const report = await inspectPage(page);
    expect(report.contrast).toEqual([]);
    expect(report.overflow).toEqual([]);
    await context.screenshot({ path: testInfo.outputPath(`tool-budget-${theme}.png`), animations: 'disabled' });
  }
  if (viewport) await page.setViewportSize(viewport);
  await patchSettings(request, { 'ui.theme': 'codex' });
  await context.getByRole('checkbox', { name: '仅看实际发给模型' }).check();
  await context.getByRole('button', { name: '原生已归档' }).click();
  await expect(context.getByText('没有符合条件的消息')).toBeVisible();
  await context.getByRole('button', { name: '刷新' }).click();
  await page.keyboard.press('Escape');
  await expect(context).not.toBeVisible();

  // 通过站内导航保留当前对话，侧栏复用同一份用量。
  await page.getByRole('link', { name: '设置', exact: true }).click();
  await page.keyboard.press('ControlOrMeta+j');
  usage = await openUsage(page);
  await expect(usage).toContainText('输入 37 · 输出 11 tokens');
  await queueAssistantTurn(request, [
    { type: 'text', text: '这轮尚未报告用量。' },
    { type: 'hang' },
    { type: 'text', text: '停止后不应到达' },
  ]);
  const input = page.getByLabel('发给助手的消息');
  await input.fill('继续，等我停止');
  await input.press('ControlOrMeta+Enter');
  await expect(page.getByText('这轮尚未报告用量。', { exact: true })).toBeVisible();
  usage = await openUsage(page);
  await expect(usage).toContainText('进行中 · 用量未报告');
  await expect(usage).toContainText('会话累计已报告 48 tokens · 1 轮用量未报告');
  await page.getByRole('button', { name: '停止', exact: true }).click();
  usage = await openUsage(page);
  await expect(usage).toContainText('已停止 · 用量未报告');
  await page.screenshot({ path: testInfo.outputPath('assistant-usage-light.png'), animations: 'disabled' });

  // 独立桌宠页从服务器读取最近对话，实际报告 0 仍是已知值。
  await patchSettings(request, { 'ui.theme': 'default' });
  await page.goto('/companion');
  await page.getByRole('button', { name: '和我说说话', exact: true }).click();
  usage = await openUsage(page);
  await expect(usage).toContainText('会话累计已报告 48 tokens');
  await queueAssistantTurn(request, [
    { type: 'usage', input: 0, output: 0 },
    { type: 'text', text: '实际零用量。' },
  ]);
  await input.fill('零值也如实记录');
  await input.press('ControlOrMeta+Enter');
  await expect(page.getByText('实际零用量。', { exact: true })).toBeVisible();
  usage = await openUsage(page);
  await expect(usage).toContainText('已完成 · 输入 0 · 输出 0 tokens');
  await expect(usage).toContainText('会话累计已报告 48 tokens · 1 轮用量未报告');
  await page.reload();
  await page.getByRole('button', { name: '和我说说话', exact: true }).click();
  usage = await openUsage(page);
  await expect(usage).toContainText('已完成 · 输入 0 · 输出 0 tokens');
  await expect(page.getByText('实际零用量。', { exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('assistant-usage-dark.png'), animations: 'disabled' });
});

test('提示缓存只在上下文折叠区与用量页展示，零分母不显示为 0%', async ({ page, request }, info) => {
  await createProject(request, null);
  await patchSettings(request, { 'ai.contextEngine': true });
  const cache: CacheSummary = {
    requests: 3,
    inputTokens: 800,
    cacheRead: 2100,
    cacheWrite: 100,
    cacheHitRate: 0.7,
    mainReason: CacheMissReason.ToolsChanged,
  };
  // 浏览器使用 FakeOpencode，模型账单和前缀归因由本地 OpenCode 集成用例验证。
  await page.route('**/assistant/conversations/*/context', async (route) => {
    const response = await route.fetch();
    const data: ContextDetailDTO = await response.json();
    await route.fulfill({ response, json: { ...data, cache } });
  });
  await page.route('**/insights?period=*', async (route) => {
    const response = await route.fetch();
    const data: InsightsSummaryDTO = await response.json();
    await route.fulfill({ response, json: { ...data, cache } });
  });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/?assistant=true');
  await queueAssistantTurn(request, [{ type: 'text', text: '已完成核对。' }]);
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  await input.fill('请完成核对');
  await input.press('ControlOrMeta+Enter');
  await expect(page.getByTestId('home-messages')).toContainText('已完成核对。');
  await expect(page.getByText('缓存命中率')).toHaveCount(0);
  await openWorkspaceTab(page, '上下文');
  const rail = page.getByRole('complementary', { name: '上下文', exact: true });
  const cachePanel = rail.locator('details').filter({ hasText: '提示缓存' });
  const summary = cachePanel.locator('summary');
  await expect(summary).toBeVisible();
  await expect(cachePanel.getByText('缓存命中率')).toBeHidden();
  await summary.click();
  await expect(cachePanel.getByText('70%', { exact: true })).toBeVisible();
  await expect(cachePanel).toContainText('工具定义变化');
  await expect(cachePanel).toContainText('缓存写入100');
  await expect(cachePanel).toContainText('缓存读取2,100');
  await rail.screenshot({ path: info.outputPath('prompt-cache-context.png'), animations: 'disabled' });
  await summary.click();
  await expect(cachePanel.getByText('缓存命中率')).toBeHidden();
  await page.goto('/insights');
  const note = page.getByText(/会话缓存命中率/);
  await expect(note).toContainText('70% · 工具定义变化');
  await page.getByRole('button', { name: '显示详细信息' }).click();
  await expect(note).toContainText('70% · 工具定义变化');
  await page.screenshot({ path: info.outputPath('prompt-cache-insights.png'), animations: 'disabled' });
  Object.assign(cache, {
    inputTokens: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cacheHitRate: null,
    mainReason: CacheMissReason.FirstTurn,
  });
  await page.reload();
  await expect(note).toContainText('命中率 — · 首次请求');
  await expect(note).not.toContainText('0%');
});
