import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import { createProject } from './helpers.ts';

test('工作区按行引用，核对变更、已发送的快照与编辑后的实施计划', async ({ page, request }) => {
  const project = await createProject(request, null);
  const file = join(project.repoPath, 'src', '中 文.ts');
  await mkdir(join(project.repoPath, 'src'));
  await writeFile(file, 'one\noriginal line\nthree\n');
  const created = await request.post(`${API_BASE}/assistant/development/conversations`, {
    headers: AUTH,
    data: { projectId: project.id, kind: 'direct', agentId: 'plan' },
  });
  expect(created.ok()).toBe(true);
  const { id }: { id: string } = await created.json();
  // Fake 按会话创建时的角色匹配。切换后的实际轮次角色由上下文面板核实。
  const queue = async (text: string) => {
    const result = await request.post(`${API_BASE}/dev/fake-opencode/scripts`, {
      headers: AUTH,
      data: {
        match: { directory: project.repoPath },
        steps: [{ type: 'text', text }],
      },
    });
    expect(result.ok()).toBe(true);
  };
  try {
    await page.goto(`/?conversation=${id}`);
    const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
    const messages = page.getByTestId('home-messages');
    const panel = (name: string) => page.getByRole('complementary', { name, exact: true });
    const files = panel('文件');
    const changes = panel('更改');
    const context = panel('上下文');
    const open = async (name: string) => {
      await page.getByRole('button', { name: '新标签页', exact: true }).click();
      await panel('新标签页').getByRole('button', { name, exact: true }).click();
      await expect(panel(name)).toBeVisible();
    };
    await open('文件');
    const width = files.getByRole('slider', { name: '调整右栏宽度' });
    const initial = Number(await width.inputValue());
    await width.press('ArrowLeft');
    await expect(width).toHaveValue(String(initial + 16));
    await files.getByRole('button', { name: '全屏' }).click();
    await expect(width).toHaveCount(0);
    await files.getByRole('button', { name: '还原分屏' }).click();
    await expect(width).toHaveValue(String(initial + 16));
    await files.getByRole('button', { name: /src/ }).click();
    await files.getByRole('button', { name: '中 文.ts', exact: true }).click();
    await expect(files.getByLabel('文件预览')).toHaveValue(/original line/);
    await files.getByRole('button', { name: '定位文件' }).click();
    await expect(files.getByRole('button', { name: '中 文.ts', exact: true })).toBeFocused();
    await files.getByRole('button', { name: '中 文.ts', exact: true }).click();
    await expect(files.getByLabel('文件预览')).toHaveValue(/original line/);
    await expect(files.getByLabel('起始行')).toBeHidden();
    const cite = files.getByText('引用文件', { exact: true });
    await cite.press('Enter');
    await expect(files.getByRole('button', { name: '引用全文' })).toBeEnabled();
    await files.getByLabel('起始行').fill('2');
    await files.getByLabel('结束行').fill('2');
    await files.getByRole('button', { name: '引用选区' }).click();
    const ref = page.getByRole('button', { name: '移除引用 src/中 文.ts:2-2' });
    await ref.click();
    await input.fill('提出方案 @中 文:2-2');
    await page.getByRole('option', { name: 'src/中 文.ts' }).click();
    await expect(ref).toBeVisible();
    await expect(input).toHaveValue('提出方案 ');
    await files.getByRole('button', { name: '查看变更' }).click();
    await expect(changes).toContainText('未跟踪');
    await expect(changes).toContainText('工作区创建时已修改');
    await expect(changes).toContainText('original line');
    await changes.getByRole('button', { name: '本轮可归因的修改' }).click();
    await expect(changes).toContainText('本轮暂无可归因的修改');
    await open('上下文');
    await expect(context).toContainText('上下文占用');
    await expect(context).not.toContainText('%');
    await expect(context).toContainText(project.name);
    await queue('先把第二行转为大写');
    await input.press('ControlOrMeta+Enter');
    await expect(messages).toContainText('先把第二行转为大写');
    await expect(ref).toHaveCount(0);
    await writeFile(file, 'changed source\n');
    const dialog = page.getByRole('dialog');
    await messages.getByRole('button', { name: /中 文.ts:2-2/ }).click();
    await expect(dialog).toContainText('original line');
    await expect(dialog).not.toContainText('changed source');
    await page.keyboard.press('Escape');
    await messages.getByRole('button', { name: '按计划实施' }).click();
    await expect(dialog).toContainText(project.repoPath);
    await dialog.getByLabel('编辑计划', { exact: true }).fill('先检查第二行是否为空');
    await queue('已经完成检查');
    await dialog.getByRole('button', { name: '确认切换到 Build 并实施' }).click();
    await expect(messages).toContainText('先检查第二行是否为空');
    await expect(messages).toContainText('已经完成检查');
    await expect(context).toContainText('Build');
    await context.getByText('原始对话记录').click();
    await context.getByRole('button', { name: /提出方案/ }).click();
    await expect(messages.locator('[data-kind="user_message"]:focus')).toContainText('提出方案');
    await open('终端');
    const terminalWidth = panel('终端').getByRole('slider', { name: '调整右栏宽度' });
    await expect(terminalWidth).toHaveValue(String(initial + 16));
    await terminalWidth.press('ArrowRight');
    await expect(terminalWidth).toHaveValue(String(initial));
    await panel('终端').getByRole('button', { name: '收起终端' }).click();
    await page.setViewportSize({ width: 840, height: 720 });
    await expect(context).toHaveCount(0);
    await input.click();
    await expect(input).toBeFocused();
    await expect(page.locator('body').evaluate((el) => el.scrollWidth <= el.clientWidth)).resolves.toBe(true);
  } finally {
    const removed = await request.delete(`${API_BASE}/assistant/conversations/${id}`, { headers: AUTH });
    expect(removed.ok()).toBe(true);
  }
});
