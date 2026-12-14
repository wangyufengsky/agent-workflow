import { AssistantToolName, MCP_ASSISTANT_TOOL_PREFIX } from '@aw/shared';
import { expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { patchSettings, queueAssistantTurn } from './helpers.ts';

test('读图专员计入协作，点击回到执行记录，消息图标只在悬停或聚焦时显示说明', async ({ page, request }, info) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  await queueAssistantTurn(request, [
    { type: 'tool', tool: 'read', input: { filePath: 'notes.md' } },
    {
      type: 'tool',
      tool: MCP_ASSISTANT_TOOL_PREFIX + AssistantToolName.AnalyzeImage,
      input: { question: '图中有哪些颜色？' },
      output: '蓝色与白色',
    },
    { type: 'text', text: '图片中有蓝色和白色。蓝色用在背景上，白色用在文字和图标上。' },
  ]);
  await page.goto('/?assistant=true');
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  await input.fill('请识别图片中的颜色');
  await input.press('ControlOrMeta+Enter');
  const stream = page.getByTestId('home-messages');
  const answer = stream.locator('[data-message-key]').filter({ hasText: '图片中有蓝色和白色。' });
  const copy = answer.getByRole('button', { name: '复制消息', exact: true });
  await expect(copy.locator('svg')).toHaveCount(1);
  await expect(answer.getByRole('tooltip')).toHaveCount(0);
  const toolbar = page.getByRole('region', { name: '对话工具' });
  await toolbar.getByRole('button', { name: '协作 1', exact: true }).click();
  const panel = page.getByRole('complementary', { name: '协作' });
  const row = panel.getByRole('region', { name: '已结束' }).getByRole('button', { name: /图像处理员/ });
  await expect(row).toContainText('子智能体');
  await expect(row).toContainText('已完成');
  await expect(panel).not.toContainText('蓝色与白色');
  await row.click();
  await expect(stream.getByText('蓝色与白色', { exact: true })).toBeVisible();
  await stream.getByText('请图像处理员读图', { exact: true }).click();
  for (const theme of ['codex', 'default']) {
    await patchSettings(request, { 'ui.theme': theme });
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await copy.hover();
    await expect(answer.getByRole('tooltip')).toHaveText('复制消息');
    await expect(answer.getByRole('tooltip')).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: info.outputPath('specialists-' + theme + '.png'), animations: 'disabled' });
  }
  await input.hover();
  await expect(answer.getByRole('tooltip')).toHaveCount(0);
  await copy.focus();
  await page.keyboard.press('Tab');
  await expect(answer.getByRole('tooltip')).toHaveText('发起协作');
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: '发起协作' });
  await expect(dialog.getByRole('button', { name: '知识问答' })).toBeVisible();
  await expect(dialog.getByRole('button', { name: /子智能体|委派|图像处理员/ })).toHaveCount(0);
  await page.keyboard.press('Escape');
  const fork = answer.getByRole('button', { name: '从这里分支' });
  await fork.hover();
  await expect(answer.getByRole('tooltip')).toHaveText('从这里分支');
  await fork.click();
  await expect(page.getByRole('dialog', { name: '从这里分支' })).toBeVisible();
});

test('重开长对话后从协作加载旧页并展开图像处理员的原始记录', async ({ page, request }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  await page.goto('/?assistant=true');
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  const stream = page.getByTestId('home-messages');
  for (let i = 0; i < 9; i++) {
    const reply = { type: 'text' as const, text: `已核对第 ${i + 1} 份材料` };
    const photo = {
      type: 'tool' as const,
      tool: MCP_ASSISTANT_TOOL_PREFIX + AssistantToolName.AnalyzeImage,
      input: {},
      output: '首份材料是风景照',
    };
    await queueAssistantTurn(request, i === 0 ? [photo, reply] : [reply]);
    await input.fill(`核对第 ${i + 1} 份材料`);
    await input.press('ControlOrMeta+Enter');
    await expect(stream).toContainText(reply.text);
    await expect(page.getByRole('button', { name: '停止', exact: true })).toHaveCount(0);
  }
  await page.reload();
  await expect(stream.getByRole('button', { name: '加载更早的消息' })).toBeVisible();
  await expect(stream.getByText('请图像处理员读图')).toHaveCount(0);
  await page.setViewportSize({ width: 1024, height: 720 });
  await page.getByRole('region', { name: '对话工具' }).getByRole('button', { name: '协作 1', exact: true }).click();
  const panel = page.getByRole('complementary', { name: '协作' });
  await panel.getByRole('button', { name: /图像处理员/ }).click();
  await expect(panel).toBeHidden();
  await expect(stream.getByText('首份材料是风景照', { exact: true })).toBeInViewport();
});
