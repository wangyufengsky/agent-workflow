import { AssistantToolName, DeliveryStrategy, ThemeId } from '@aw/shared';
import { expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import {
  createProject,
  deferredAppTool,
  MIN_WINDOW,
  passReview,
  patchSettings,
  queueAssistantTurn,
  queueTurn,
  startTask,
  submitResult,
  TASK_RUN_TIMEOUT_MS,
} from './helpers.ts';
import { inspectPage } from './walkthrough.ts';

test('在原发言处暂停任务接续，交付后手动恢复，区分已唤醒和后续处理', async ({ page, request }, info) => {
  const project = await createProject(request, null);
  const settings = await (await request.get(API_BASE + '/settings', { headers: AUTH })).json();
  try {
    await queueTurn(request, project, { title: '定位根因' }, [submitResult('核对了退款取整')]);
    await queueTurn(request, project, { title: '修复' }, [
      { type: 'edit', file: 'refund.ts', content: 'export const refund=1;' },
      submitResult('已修复退款取整'),
    ]);
    await queueTurn(request, project, { agent: 'aw-reviewer' }, [passReview]);
    await startTask(page, project, '修 Bug', '修复退款取整');
    await expect(page.getByTestId('result-card').getByRole('button', { name: '创建 PR' })).toBeVisible({
      timeout: TASK_RUN_TIMEOUT_MS,
    });
    const taskId = new URL(page.url()).pathname.split('/').at(-1);
    if (!taskId) throw new Error('Missing task ID');
    await queueAssistantTurn(request, [
      deferredAppTool(AssistantToolName.SessionWaitFor, {
        delivery: { taskId, mode: 'merged' },
        instruction: '核对退款规则，整理上线汇报的结论。',
      }),
      { type: 'text', text: '等代码合入后，我会在这里继续。' },
    ]);
    await page.goto('/?assistantProjectId=' + project.id);
    const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
    await input.fill('等退款取整修复合并后，再整理上线汇报的结论。');
    await input.press('ControlOrMeta+Enter');
    const stream = page.getByTestId('home-messages');
    const wait = stream.getByRole('article', { name: '条件接续' });
    await expect(wait).toContainText('等待中');
    await expect(wait.getByRole('link', { name: /合并代码/ })).toHaveAttribute('href', new RegExp('/tasks/' + taskId));
    for (const theme of [ThemeId.Codex, ThemeId.Default]) {
      await patchSettings(request, { 'ui.theme': theme });
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await page.setViewportSize(theme === ThemeId.Default ? MIN_WINDOW : { width: 1440, height: 900 });
      expect(await inspectPage(page)).toMatchObject({ contrast: [], overflow: [] });
      await page.screenshot({ path: info.outputPath('condition-' + theme + '.png'), animations: 'disabled' });
    }
    await page.goto('/schedules');
    const overview = page.getByRole('region', { name: '会话定时' }).getByRole('article', { name: '条件接续' });
    await expect(overview).toContainText('等待中');
    await overview.getByRole('link', { name: '查看原发言' }).click();
    await expect(stream).toContainText('等退款取整修复合并后，再整理上线汇报的结论。');
    await wait.getByRole('button', { name: '暂停' }).click();
    await expect(wait).toContainText('已暂停');
    const result = await request.post(API_BASE + '/tasks/' + taskId + '/deliver', {
      headers: AUTH,
      data: { strategy: DeliveryStrategy.Squash },
    });
    await expect(result).toBeOK();
    await page.reload();
    await expect(wait).toContainText('已暂停');
    await expect(wait).toContainText('已满足');
    await queueAssistantTurn(request, [{ type: 'text', text: '修复已合入，我会先把汇报措辞交给你核对。' }]);
    await wait.getByRole('button', { name: '恢复' }).click();
    await expect(wait).toContainText('已唤醒');
    await expect(wait).toContainText('后续回执');
    await expect(wait.getByRole('button', { name: '恢复' })).toHaveCount(0);
    await expect(stream).toContainText('我会先把汇报措辞交给你核对');
  } finally {
    await patchSettings(request, { 'ui.theme': settings['ui.theme'] });
  }
});
