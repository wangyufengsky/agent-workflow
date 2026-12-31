import { type AssistantHistoryPage, ErrorCode, ThemeId, TranscriptEntryKind } from '@aw/shared';
import { expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import { createProject, patchSettings, queueAssistantTurn } from './helpers.ts';

test('原会话缺失时保留草稿，可选原服务或确认从本地历史续聊', async ({ page, request }, info) => {
  const project = await createProject(request, null);
  const saved = await (await request.get(`${API_BASE}/settings`, { headers: AUTH })).json();
  try {
    await patchSettings(request, { 'ui.theme': ThemeId.Codex });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/?assistantProjectId=${project.id}`);
    const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
    const messages = page.getByTestId('home-messages');
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await queueAssistantTurn(request, [{ type: 'text', text: '先对照两份清单，标出差异。' }]);
    await input.fill('如何核对清单？');
    await input.press('ControlOrMeta+Enter');
    await expect(messages).toContainText('标出差异');
    const id = new URL(page.url()).searchParams.get('conversation');
    expect(id).toBeTruthy();
    const history: AssistantHistoryPage = await (
      await request.get(`${API_BASE}/assistant/conversations/${id}/history`, { headers: AUTH })
    ).json();
    const seq = history.entries.findLast((e) => e.kind === TranscriptEntryKind.Text)?.seq;
    expect(seq).toBeDefined();
    // 真实跨库与错误翻译由 OpenCode 用例覆盖。这里只替换这一条失败响应，分支仍写真实历史。
    await page.route(
      `**/assistant/conversations/${id}/messages`,
      (route) =>
        route.fulfill({
          status: 409,
          json: {
            error: { code: ErrorCode.AssistantSessionMissing, message: 'Session missing', details: { id, seq } },
          },
        }),
      { times: 1 },
    );
    const draft = '继续整理差异，按编号排序。';
    await input.fill(draft);
    await input.press('ControlOrMeta+Enter');
    await expect(button('切回原服务')).toBeVisible();
    await expect(input).toHaveValue(draft);
    await page.screenshot({ path: info.outputPath('recovery-light.png'), animations: 'disabled' });
    await button('切回原服务').click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('button', { name: '由 AW 启动' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await patchSettings(request, { 'ui.theme': ThemeId.Default });
    await expect(page.locator('html')).toHaveAttribute('data-theme', ThemeId.Default);
    await button('基于历史继续').click();
    await expect(dialog).toContainText('下次发送时');
    await page.screenshot({ path: info.outputPath('recovery-dark.png'), animations: 'disabled' });
    await button('创建分支').click();
    await expect(button('返回分支起点')).toBeVisible();
    await expect(messages).toContainText('标出差异');
    await expect(messages).not.toContainText(draft);
    await expect(input).toHaveValue(draft);
    await expect(button('切回原服务')).toHaveCount(0);
    await button('返回分支起点').click();
    await expect(input).toHaveValue(draft);
    await expect(messages).not.toContainText(draft);
  } finally {
    await patchSettings(request, { 'ui.theme': saved['ui.theme'] });
  }
});
