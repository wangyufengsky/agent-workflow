import { randomUUID } from 'node:crypto';
import { ThemeId } from '@aw/shared';
import { expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { outline, subject } from './collaboration-samples.ts';
import { API_BASE, AUTH } from './env.ts';
import { createProject, patchSettings, queueResearchTurn, queueWriterTurn } from './helpers.ts';

test('本会话的五项协作按状态分组，任务中心打开独立任务不改变归属', async ({ page, request, ownConversation }, info) => {
  const project = await createProject(request, null);
  const post = async (path: string, data: Record<string, unknown>) => {
    const result = await request.post(API_BASE + path, { headers: AUTH, data });
    await expect(result).toBeOK();
    return result;
  };
  const owner = await post('/assistant/development/conversations', {
    projectId: project.id,
    kind: 'direct',
    agentId: 'plan',
  });
  const { id }: { id: string } = await owner.json();
  ownConversation(id);
  const title = '订单退款流程改造';
  await expect(
    await request.patch(`${API_BASE}/assistant/conversations/${id}`, { headers: AUTH, data: { title } }),
  ).toBeOK();
  await page.setViewportSize({ width: 1500, height: 900 });
  await page.goto('/?conversation=' + id);
  const toolbar = page.getByRole('region', { name: '对话工具' });
  const panel = page.getByRole('complementary', { name: '协作', exact: true });
  const launch = panel.getByRole('button', { name: '发起协作', exact: true });
  const more = panel.getByRole('button', { name: '更多协作操作' });
  const tab = page.getByRole('tab', { name: '协作', exact: true });
  await toolbar.getByRole('button', { name: '协作', exact: true }).click();
  await expect(panel).toContainText('此对话还没有发起工作');
  await expect(panel.getByRole('region')).toHaveCount(0);
  await launch.click();
  const choices = page.getByRole('dialog', { name: '发起协作' });
  await expect(choices.getByRole('button', { name: '知识问答' })).toBeVisible();
  await expect(choices.getByRole('button', { name: '制作 PPT' })).toBeVisible();
  await expect(choices.getByRole('button', { name: /委派/ })).toHaveCount(0);
  await choices.getByRole('button', { name: '开发任务' }).click();
  const form = page.getByRole('dialog', { name: '转为任务' });
  const task = '完善退款回调与状态同步';
  await form.getByLabel('需求', { exact: true }).fill(task);
  const transfer = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/assistant/task-transfers'));
  await form.getByRole('button', { name: '保存草稿' }).click();
  const { workflowId } = (await transfer).postDataJSON().task;
  const detail = page.getByRole('complementary', { name: '任务详情' });
  await expect(detail).toContainText(task);
  const independent = '独立创建的对账单检查';
  await post('/tasks', { projectId: project.id, workflowId, requirement: independent, start: false });
  await tab.click();
  await expect(panel.getByRole('region')).toHaveCount(1);
  await expect(panel.getByRole('region', { name: '进行中' })).toContainText(task);

  // 两个目标完全相同的真实委派按各自 ID 计数，已结束的问答失败也保留。
  for (const result of ['核对回调入口', '核对状态变更']) {
    await post('/dev/fake-opencode/scripts', {
      match: { agent: 'aw-development-readonly', directory: project.repoPath },
      steps: [{ type: 'text', text: result }],
    });
    const response = await post(`/assistant/conversations/${id}/delegations`, {
      requestId: randomUUID(),
      goal: '退款链路分析',
      expected: result,
      agentId: 'readonly',
      isolated: false,
      allowWrite: false,
    });
    ownConversation((await response.json()).childId);
  }
  await queueResearchTurn(request, project, [
    { type: 'error', name: 'APIError', message: 'fixture-private-diagnostic' },
  ]);
  await post('/assistant/collaborations/knowledge', {
    source: { id },
    question: { projectId: project.id, question: '退款表与订单表如何关联？' },
  });
  await queueWriterTurn(request, project, [{ type: 'callTool', name: 'submit_outline', args: outline }]);
  await post('/assistant/collaborations/decks', {
    source: { id },
    deck: { projectId: project.id, brief: subject, materials: [{ kind: 'text', content: '退款流程' }] },
  });

  const check = async () => {
    await expect(toolbar.getByRole('button', { name: '协作 5', exact: true })).toBeVisible();
    await expect(panel.getByText(/订单退款流程改造\s*·\s*5 项/)).toBeVisible();
    await expect(launch).toHaveCount(1);
    await expect(panel.getByRole('heading', { level: 3 })).toHaveText(['需要你处理 · 1', '进行中 · 1', '已结束 · 3']);
    const groups = panel.getByRole('region');
    await expect(groups.getByRole('button')).toHaveCount(5);
    await expect(groups.getByRole('button', { name: /退款链路分析.*子智能体.*已完成/ })).toHaveCount(2);
    await expect(groups.getByRole('button', { name: /退款流程说明.*PPT.*大纲待确认/ })).toHaveCount(1);
    await expect(groups.getByRole('button', { name: /完善退款回调与状态同步.*开发任务.*草稿/ })).toHaveCount(1);
    const failed = panel
      .getByRole('region', { name: '已结束' })
      .getByRole('button', { name: /退款表与订单表如何关联/ });
    await expect(failed).toContainText('知识问答 · 失败');
    await expect(failed).toContainText('模型服务返回了错误');
    await expect(failed).toContainText('重试');
    await expect(failed).not.toContainText('fixture-private-diagnostic');
    await expect(groups.getByRole('button', { name: new RegExp(independent) })).toHaveCount(0);
  };
  await check();
  await expect(panel.getByRole('button', { name: /汇总结果|转为任务/ })).toHaveCount(0);
  const settings = await request.get(API_BASE + '/settings', { headers: AUTH });
  await expect(settings).toBeOK();
  const theme = (await settings.json())['ui.theme'];
  try {
    for (const value of [ThemeId.Default, ThemeId.Codex]) {
      await patchSettings(request, { 'ui.theme': value });
      await expect(page.locator('html')).toHaveAttribute('data-theme', value);
      await page.screenshot({ path: info.outputPath(`groups-${value}.png`), animations: 'disabled', scale: 'css' });
    }
  } finally {
    await patchSettings(request, { 'ui.theme': theme });
  }
  await more.press('Enter');
  await expect(panel.getByRole('button', { name: '汇总结果' })).toBeVisible();
  await expect(panel.getByRole('button', { name: '转为任务' })).toBeVisible();
  await more.press('Space');
  await expect(more).toHaveAttribute('aria-expanded', 'false');
  await page
    .getByRole('navigation', { name: 'Agent Workflow' })
    .getByRole('button', { name: /^任务(?:\s*\d+)?$/ })
    .click();
  const tasks = page.getByRole('complementary', { name: '任务', exact: true });
  await expect(tasks).toContainText(task);
  await tasks.getByRole('button', { name: new RegExp(independent) }).click();
  await expect(detail).toContainText(independent);
  await tab.click();
  await check();
  await page.setViewportSize({ width: 1024, height: 700 });
  await expect(launch).toBeInViewport({ ratio: 1 });
  await expect(more).toBeInViewport({ ratio: 1 });
  for (const row of await panel.getByRole('region').getByRole('button').all()) {
    await row.scrollIntoViewIfNeeded();
    await expect(row).toBeInViewport({ ratio: 1 });
  }
});
