import { join } from 'node:path';
import { expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import { createProject, patchSettings, queueAssistantTurn } from './helpers.ts';

test('原文保留在各次交接线上方，展开最新摘要可回看之前版本', async ({ page, request }) => {
  await patchSettings(request, {
    'ui.theme': 'codex',
    'ai.contextEngine': true,
    'ai.defaultModel': 'opencode/fake-model',
  });
  const project = await createProject(request, null);
  await page.goto(`/?projectId=${project.id}`);
  const input = page.getByRole('textbox', { name: '告诉助手，或开始任务' });
  const stream = page.getByTestId('home-messages');
  const usage = page.getByRole('dialog', { name: '助手用量' }).and(page.locator(':popover-open'));
  const meter = page.getByRole('button', { name: '助手用量', exact: true });
  for (let i = 1; i <= 3; i++) {
    await queueAssistantTurn(request, [
      { type: 'text', text: `原始答复 ${i}${'。核对过数据'.repeat(7)}` },
      { type: 'usage', input: i === 2 ? 109200 : 24000, output: 20 },
    ]);
    await input.fill(`核对任务 ${i}`);
    await input.press('ControlOrMeta+Enter');
    await expect(stream.getByText(`原始答复 ${i}`)).toBeVisible();
    if (i === 1) continue;
    await expect(meter).toHaveAccessibleDescription(i === 2 ? /91%/ : /20%/);
    const result = await request.post(`${API_BASE}/dev/fake-opencode/scripts`, {
      headers: AUTH,
      data: { match: { title: 'Context summary' }, steps: [{ type: 'text', text: `核对结果 v${i - 1}` }] },
    });
    expect(result.ok()).toBe(true);
    await meter.click();
    await usage.getByRole('button', { name: '压缩上下文' }).click();
    await expect(stream.getByText(/此处以上上下文已压缩/)).toHaveCount(i - 1);
    await expect(meter).toHaveAccessibleDescription(/压缩后估算.*\d+%/);
    await expect(meter).toHaveText(/^≈\d+%$/);
    await expect(meter).not.toContainText('91%');
    const previews = process.env.AW_ASSISTANT_HISTORY_SCREENSHOTS;
    if (i === 2 && previews) {
      for (const theme of ['codex', 'default']) {
        await patchSettings(request, { 'ui.theme': theme });
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        await page.screenshot({ path: join(previews, `meter-${theme}.png`), animations: 'disabled' });
      }
      await patchSettings(request, { 'ui.theme': 'codex' });
    }
    await page.keyboard.press('Escape');
  }
  await page.reload();
  await expect(meter).toHaveAccessibleDescription(/压缩后估算.*\d+%/);
  const markers = stream.getByText('此处以上上下文已压缩 · 查看摘要（共 2 次）');
  await expect(markers).toHaveCount(2);
  await expect(stream).toHaveText(/原始答复 1.*查看摘要.*核对任务 2.*原始答复 2.*查看摘要.*核对任务 3.*原始答复 3/s);
  await expect(stream.getByText('核对结果 v2')).not.toBeVisible();
  await markers.last().click();
  await expect(stream.getByText('核对结果 v2')).toBeVisible();
  await stream.getByText(/第 1 次 · 手动压缩/).click();
  await expect(stream.getByText('核对结果 v1')).toBeVisible();
  const dir = process.env.AW_ASSISTANT_HISTORY_SCREENSHOTS;
  if (dir) await page.screenshot({ path: join(dir, 'compactions.png'), animations: 'disabled' });
});

test('在角色页选择上下文管理员的独立模型和档位，重开仍生效', async ({ page, request }) => {
  await createProject(request, null);
  await page.goto('/roles');
  const manager = page.getByRole('button', { name: '上下文管理员', exact: true });
  await manager.click();
  const model = page.getByRole('combobox', { name: '模型', exact: true });
  const effort = page.getByRole('combobox', { name: '思考强度', exact: true });
  await expect(model.locator('option:checked')).toHaveText('跟随当前会话模型');
  const saved = () => page.waitForResponse((r) => r.request().method() === 'PUT' && r.url().includes('/roles/'));
  const selection = saved();
  await model.selectOption('opencode/fake-model');
  const url = (await selection).url();
  try {
    const override = saved();
    await effort.selectOption('v:deep');
    expect((await override).ok()).toBe(true);
    await page.reload();
    await manager.click();
    await expect(model).toHaveValue('opencode/fake-model');
    await expect(effort).toHaveValue('v:deep');
  } finally {
    expect((await request.put(url, { headers: AUTH, data: { model: null, effort: null } })).ok()).toBe(true);
  }
});
