import { join } from 'node:path';
import { AssistantToolName as Tool } from '@aw/shared';
import { expect, type Page } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { appTool, createProject, deferredAppTool, patchSettings, queueAssistantTurn } from './helpers.ts';

async function editInDrawer(page: Page) {
  await page.getByRole('button', { name: '定时任务 1', exact: true }).click();
  const drawer = page.getByRole('dialog', { name: '定时任务', exact: true });
  const card = drawer.getByRole('article', { name: '检查构建' });
  await expect(card).toContainText('每 30 分钟');
  await card.getByRole('button', { name: '暂停' }).click();
  await expect(card).toContainText('已暂停');
  await card.getByRole('button', { name: '编辑' }).click();
  await card.getByLabel('任务标题').fill('发布前检查');
  await card.getByLabel('执行指令').fill('核对构建结果和回归测试');
  await card.getByRole('button', { name: 'Cron' }).click();
  await card.getByLabel('五段 Cron 表达式').fill('0 9 * * 1-5');
  await card.getByLabel('执行次数上限').fill('3');
  await card.getByRole('button', { name: '保存' }).click();
  const edited = drawer.getByRole('article', { name: '发布前检查' });
  await expect(edited).toContainText('0 9 * * 1-5');
  await expect(edited).toContainText('0 / 3 次');
  const dir = process.env.AW_ASSISTANT_HISTORY_SCREENSHOTS;
  if (dir) await page.screenshot({ path: join(dir, 'session-timers.png'), animations: 'disabled' });
  await drawer.getByRole('button', { name: '关闭' }).click();
  await expect(page.getByRole('button', { name: '定时任务', exact: true })).toBeVisible();
}

test('取消等待，抽屉修改计划，跨全局分区恢复、跳转与删除', async ({ page, request }) => {
  await patchSettings(request, { 'ui.theme': 'codex' });
  const project = await createProject(request, null);
  await page.goto(`/?projectId=${project.id}`);
  const input = page.getByRole('textbox', { name: '告诉助手，或开始任务' });
  await queueAssistantTurn(request, [
    deferredAppTool(Tool.SessionScheduleCreate, {
      title: '检查构建',
      prompt: '查看构建日志',
      kind: 'interval',
      spec: '30',
    }),
    appTool(Tool.SessionWait, { delaySeconds: 600, reason: '等待首次构建完成' }),
    { type: 'text', text: '已安排构建检查。' },
  ]);
  await input.fill('跟进构建');
  await input.press('ControlOrMeta+Enter');
  const bar = page.getByRole('status').filter({ hasText: '等待首次构建完成' });
  await expect(bar).toContainText(/预计 .* 唤醒/);
  const dir = process.env.AW_ASSISTANT_HISTORY_SCREENSHOTS;
  if (dir) await page.screenshot({ path: join(dir, 'session-wait.png'), animations: 'disabled' });
  await bar.getByRole('button', { name: '取消等待' }).click();
  await expect(bar).not.toBeVisible();
  await editInDrawer(page);
  await page.goto('/schedules');
  const list = page.getByRole('region', { name: '会话定时' });
  const card = list.getByRole('article', { name: '发布前检查' });
  await expect(card).toContainText('核对构建结果和回归测试');
  await card.getByRole('button', { name: '恢复' }).click();
  await expect(card).toContainText('下次');
  if (dir) await page.screenshot({ path: join(dir, 'session-global.png'), animations: 'disabled' });
  await card.getByRole('link', { name: /打开会话 · 跟进构建/ }).click();
  await expect(page.getByTestId('home-messages')).toContainText('已安排构建检查。');
  await expect(page.getByRole('button', { name: '定时任务 1' })).toBeVisible();
  await page.goBack();
  await card.getByRole('button', { name: '删除' }).click();
  await page
    .getByRole('dialog', { name: /删除定时任务/ })
    .getByRole('button', { name: '删除' })
    .click();
  await expect(card).toHaveCount(0);
  await page.reload();
  await expect(list).toContainText('还没有会话定时任务。');
});
