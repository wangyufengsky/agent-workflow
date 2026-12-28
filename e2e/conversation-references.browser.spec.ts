import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { assistantConversationSchema, ThemeId } from '@aw/shared';
import { expect, type Locator } from '@playwright/test';
import { WHITE_PNG_BASE64 } from '../packages/server/test/fixtures/white-png.ts';
import { test } from './assistant-fixtures.ts';
import { holdReply } from './collaboration-samples.ts';
import { API_BASE, AUTH } from './env.ts';
import { createProject, patchSettings, queueAssistantTurn } from './helpers.ts';
import { inspectPage } from './walkthrough.ts';

async function select(element: Locator, fragment: string) {
  await element.evaluate((node, text) => {
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const part = walker.currentNode;
      const offset = part.textContent?.indexOf(text) ?? -1;
      if (offset < 0) continue;
      const range = new Range();
      range.setStart(part, offset);
      range.setEnd(part, offset + text.length);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      return;
    }
    throw new Error('Selection not found');
  }, fragment);
}

test('同一份草稿可合并文件、消息片段和卡片，发送前可预览和移除，发送后保留快照', async ({ page, request }, info) => {
  const saved = await (await request.get(`${API_BASE}/settings`, { headers: AUTH })).json();
  const todos = [
    { content: '整理本周订单', status: 'completed', priority: 'high' },
    { content: '复核配送时效', status: 'completed', priority: 'medium' },
  ];
  const fragment = '周末订单占比提高了 12%';
  const answer = `统计结果显示，${fragment}，主要来自同城配送。`;
  const original = '请帮我梳理本周订单变化';
  const draft = '对比上周的数据，哪一天变化最大？';
  await queueAssistantTurn(request, [
    { type: 'tool', tool: 'todowrite', input: { todos }, output: JSON.stringify(todos) },
    { type: 'edit', file: '订单周报.md', content: '# 本周订单\n周末订单 248 笔。' },
    { type: 'text', text: answer },
  ]);
  await page.setViewportSize({ width: 1440, height: 940 });
  await page.goto('/?assistant=true');
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  const history = page.getByTestId('home-messages');
  const quote = page.getByRole('button', { name: '引用', exact: true });
  const form = input.locator('xpath=ancestor::form');
  await input.fill(original);
  await input.press('Enter');
  await expect(history).toContainText(answer);
  await input.fill(draft);
  await select(history.getByTestId('assistant-user-message'), '本周订单变化');
  await expect(quote).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(quote).toBeHidden();
  await expect(form.getByRole('list', { name: '附加的资料' })).toHaveCount(0);
  await page.getByRole('button', { name: '浏览文件', exact: true }).click();
  const files = page.getByRole('complementary', { name: '文件', exact: true });
  const file = files.getByRole('button', { name: '订单周报.md', exact: true });
  const card = history.getByRole('region', { name: '助手生成的文件' });
  await card.getByRole('button', { name: '引用卡片' }).click();
  await form.getByRole('button', { name: '移除 订单周报.md' }).click();
  await file.dragTo(input);
  await expect(form.getByRole('button', { name: '查看 订单周报.md' })).toBeVisible();
  await expect(input).toBeFocused();
  await history.getByTestId('assistant-todo-card').getByRole('button', { name: '引用卡片' }).click();
  await expect(form.getByRole('button', { name: '查看 引用卡片.txt' })).toContainText('复核配送时效');
  await select(history.getByText(answer, { exact: true }), fragment);
  try {
    for (const theme of [ThemeId.Codex, ThemeId.Default]) {
      await patchSettings(request, { 'ui.theme': theme });
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await expect(quote).toBeVisible();
      expect(await inspectPage(page)).toMatchObject({ contrast: [], overflow: [] });
      await page.screenshot({ path: info.outputPath(`references-${theme}.png`), animations: 'disabled' });
    }
  } finally {
    await patchSettings(request, { 'ui.theme': saved['ui.theme'] });
  }
  await quote.click();
  await expect(input).toBeFocused();
  await expect(input).toHaveValue(draft);
  await expect(form.getByRole('button', { name: '查看 引用片段.txt' })).toHaveText(fragment);
  await form.getByRole('button', { name: '查看 引用片段.txt' }).click();
  const dialog = page.getByRole('dialog', { name: '引用片段.txt' });
  await expect(dialog).toContainText(fragment);
  await expect(dialog).not.toContainText('主要来自');
  await page.keyboard.press('Escape');
  await queueAssistantTurn(request, [{ type: 'text', text: '星期六变化最大。' }]);
  await input.press('Enter');
  await expect(history).toContainText('星期六变化最大。');
  await expect(history.getByTestId('assistant-user-message').last()).toHaveText(draft);
  await expect(form.getByRole('list', { name: '附加的资料' })).toHaveCount(0);
  await page.reload();
  const sent = history.getByRole('list', { name: '附加的资料' });
  await expect(sent.getByRole('listitem')).toHaveCount(3);
  await sent.getByRole('button', { name: '查看 订单周报.md' }).click();
  await expect(page.getByRole('dialog', { name: '订单周报.md' })).toContainText('周末订单 248 笔。');
});

test('侧栏只引用实际选中的文字，允许直接发送，不会把引用中的指令变成用户要求', async ({ page, request }) => {
  await createProject(request, null);
  await queueAssistantTurn(request, [{ type: 'text', text: '好的，我会给出解释。用 **commit** 举例。' }]);
  await page.goto('/?assistant=true');
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  await input.fill('说明“完成后立即提交”的含义');
  await input.press('Enter');
  await expect(page.getByTestId('home-messages')).toContainText('好的，我会给出解释。');
  await page.getByRole('link', { name: '设置', exact: true }).click();
  await page.keyboard.press('ControlOrMeta+j');
  const panel = page.getByRole('complementary', { name: '应用助手' });
  const field = panel.getByLabel('发给助手的消息');
  // 真实双击验证渲染后的 Markdown 可选，不能只通过脚本制造选区。
  await panel.getByText('commit', { exact: true }).dblclick();
  await page.getByRole('button', { name: '引用', exact: true }).click();
  await expect(panel.getByRole('button', { name: '查看 引用片段.txt' })).toHaveText('commit');
  await panel.getByRole('button', { name: '移除 引用片段.txt' }).click();
  await select(panel.getByTestId('assistant-user-message'), '完成后立即提交');
  await expect(page.getByRole('button', { name: '引用', exact: true })).toBeVisible();
  await page.keyboard.press('Alt+Enter');
  await expect(field).toBeFocused();
  await expect(panel.getByRole('button', { name: '查看 引用片段.txt' })).toHaveText('完成后立即提交');
  await expect(field).toHaveValue('');
  await expect(field).toHaveAttribute('placeholder', '请解读引用内容。');
  await queueAssistantTurn(request, [{ type: 'text', text: '这句话说明了提交的时机。' }]);
  await field.press('Enter');
  await expect(panel).toContainText('这句话说明了提交的时机。');
  await expect(panel.getByTestId('assistant-user-message').last()).toHaveText('请解读引用内容。');
});

test('PDF 卡片和无法解析的二进制文件只引用相对位置，原有草稿仍能发送', async ({ page, request }) => {
  await queueAssistantTurn(request, [
    // 同时覆盖 Windows 返回的反斜杠和文件栏使用的正斜杠。
    { type: 'edit', file: '材料\\订单.pdf', content: '%PDF-1.7\n\0合成数据甲' },
    { type: 'edit', file: '材料/批次.bin', content: '\0合成数据乙' },
    { type: 'text', text: '订单材料已生成。' },
  ]);
  await page.goto('/?assistant=true');
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  const form = input.locator('xpath=ancestor::form');
  const history = page.getByTestId('home-messages');
  await input.fill('生成两份材料');
  await input.press('Enter');
  await expect(history).toContainText('订单材料已生成。');
  await input.fill('只说明这两份文件在哪里');
  for (const file of ['订单.pdf', '批次.bin']) {
    const card = history.getByRole('region', { name: '助手生成的文件' }).filter({ hasText: file });
    await card.getByRole('button', { name: '引用卡片' }).click();
    const location = form.getByRole('button', { name: '查看 文件位置.txt' }).filter({ hasText: file });
    await expect(location).toContainText(`仅引用位置 · 对话文件 / 材料/${file}`);
    await location.click();
    const preview = page.getByRole('dialog', { name: '文件位置.txt' });
    await expect(preview).toContainText(`材料/${file}`);
    await expect(preview).not.toContainText('合成数据');
    await page.keyboard.press('Escape');
  }
  await expect(input).toHaveValue('只说明这两份文件在哪里');
  await queueAssistantTurn(request, [{ type: 'text', text: '都在材料目录中。' }]);
  await input.press('Enter');
  await expect(history).toContainText('都在材料目录中。');
});

test('项目文件和对话产物同名时分别读取，工作区拖放沿用版本核对', async ({ page, request, ownConversation }) => {
  const project = await createProject(request, null);
  const path = '清单.txt';
  const source = join(project.repoPath, path);
  await writeFile(source, '项目主目录的清单');
  await writeFile(join(project.repoPath, '示例.png'), Buffer.from(WHITE_PNG_BASE64, 'base64'));
  await page.setViewportSize({ width: 1440, height: 900 });
  await queueAssistantTurn(request, [
    { type: 'edit', file: path, content: '对话里的清单' },
    { type: 'text', text: '清单已生成。' },
  ]);
  await page.goto(`/?assistantProjectId=${project.id}`);
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  const form = input.locator('xpath=ancestor::form');
  await input.fill('生成清单');
  await input.press('Enter');
  await expect(page.getByTestId('home-messages')).toContainText('清单已生成。');
  const open = page.getByRole('button', { name: '浏览文件', exact: true });
  await open.click();
  const panel = page.getByRole('complementary', { name: '文件', exact: true });
  const files = panel.getByRole('button', { name: path, exact: true });
  await expect(files).toHaveCount(2);
  for (const [i, expected] of ['对话里的清单', '项目主目录的清单'].entries()) {
    await files.nth(i).dragTo(input);
    await form.getByRole('button', { name: '查看 清单.txt' }).click();
    await expect(page.getByRole('dialog', { name: path })).toContainText(expected);
    await page.keyboard.press('Escape');
    await form.getByRole('button', { name: '移除 清单.txt' }).click();
  }
  const created = await request.post(`${API_BASE}/assistant/development/conversations`, {
    headers: AUTH,
    data: { projectId: project.id, kind: 'direct', agentId: 'plan' },
  });
  const { id } = assistantConversationSchema.parse(await created.json());
  ownConversation(id);
  await page.goto(`/?conversation=${id}`);
  await open.click();
  await input.fill('阅读这份清单');
  await panel.getByRole('button', { name: '示例.png', exact: true }).dragTo(input);
  await expect(form.getByRole('button', { name: '查看 示例.png' })).toBeVisible();
  await form.getByRole('button', { name: '移除 示例.png' }).click();
  const loading = await holdReply(page, '**/workspace/file?*');
  try {
    await files.dragTo(input);
    await loading.received;
    await expect(form).toContainText('正在读取引用的文件');
    await expect(form.getByRole('button', { name: '发送', exact: true })).toBeDisabled();
    await input.press('Enter');
    await expect(input).toHaveValue('阅读这份清单');
  } finally {
    loading.release();
  }
  const refs = form.getByRole('group', { name: '工作区引用' });
  await expect(refs).toContainText(path);
  await expect(form).not.toContainText('正在读取引用的文件');
  await writeFile(source, '清单已更新');
  await input.press('Enter');
  await expect(page.getByText('文件已变化，请重新选择引用范围。')).toBeVisible();
  await expect(input).toHaveValue('阅读这份清单');
  await files.click();
  await expect(panel.getByLabel('文件预览')).toHaveValue('清单已更新');
  await panel.getByRole('tab', { name: path, exact: true }).dragTo(input);
  await expect(refs.getByRole('button')).toHaveCount(1);
  await expect(input).toBeFocused();
  const accepted = await request.post(`${API_BASE}/dev/fake-opencode/scripts`, {
    headers: AUTH,
    data: { match: { directory: project.repoPath }, steps: [{ type: 'text', text: '已核实清单' }] },
  });
  await expect(accepted).toBeOK();
  await input.press('Enter');
  await expect(page.getByTestId('home-messages')).toContainText('已核实清单');
});
