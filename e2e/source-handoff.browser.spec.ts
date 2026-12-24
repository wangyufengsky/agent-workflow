import { getKnowledgeOp } from '@aw/shared';
import { expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import {
  createProject,
  passReview,
  patchSettings,
  queueAssistantTurn,
  queueResearchTurn,
  queueTurn,
  startTask,
  submitResult,
  TASK_RUN_TIMEOUT_MS,
} from './helpers.ts';

test('问答交接跨页返回原轮次和引用，新增问答继续同一会话，刷新保留聊天', async ({ page, request }, info) => {
  const project = await createProject(request, null);
  await patchSettings(request, { 'ui.theme': 'codex' });
  const ask = async (q: string, a: string) => {
    await queueResearchTurn(request, project, [
      {
        type: 'callTool',
        name: 'submit_answer',
        args: { answer: a + ' [1]', citations: [{ type: 'file', path: 'package.json', start_line: 1, end_line: 1 }] },
      },
    ]);
    const box = page.getByLabel('向项目提问');
    await box.fill(q);
    await box.press('Enter');
    await expect(page.getByTestId('knowledge-turn').last()).toContainText(a);
  };
  await page.goto('/knowledge?projectId=' + project.id);
  await ask('原有约束是什么？', '保留字段');
  await ask('另一个方案是什么？', '按余数分配');
  const path = new URL(page.url()).pathname;
  const conversation = getKnowledgeOp.output.parse(
    await (
      await request.get(API_BASE + path.replace('/knowledge/', '/knowledge/conversations/'), { headers: AUTH })
    ).json(),
  );
  const first = conversation.turns[0];
  if (!first) throw Error('missing first round');
  const firstRow = page.getByTestId('knowledge-turn').first();
  await page.getByLabel('向项目提问').fill('原问答的独立草稿');
  await firstRow.getByRole('button', { name: '引用 1' }).click();
  await queueAssistantTurn(request, [{ type: 'text', text: '两个方案都保留原有字段。' }]);
  const opened = page.waitForResponse(
    (r) => r.url().endsWith('/assistant/source-handoff') && r.request().method() === 'POST',
  );
  await page.getByRole('button', { name: '交给助手', exact: true }).first().click();
  const id = (await (await opened).json()).id;
  const panel = page.getByRole('complementary', { name: '应用助手' }),
    input = panel.getByLabel('发给助手的消息');
  await expect(panel).toContainText('两个方案都保留原有字段。');
  await queueAssistantTurn(request, [{ type: 'text', text: '我会保留这条验收条件。' }]);
  await input.fill('把第一轮的约束写进验收条件');
  await panel.getByRole('button', { name: '发送', exact: true }).click();
  await expect(panel).toContainText('我会保留这条验收条件。');
  await input.fill('还没发出的草稿');
  await page
    .getByRole('navigation', { name: 'Agent Workflow' })
    .getByRole('link', { name: '设置', exact: true })
    .click();
  await panel.getByRole('button', { name: /返回问答.*第 1 轮.*引用 1/ }).click();
  await expect(page).toHaveURL(new RegExp('turn=' + first.id + '&cite=1'));
  await expect(page.getByRole('complementary', { name: '引用原文' })).toContainText('package.json');
  await page.getByRole('button', { name: '关闭原文' }).click();
  await expect(page.getByLabel('向项目提问')).toHaveValue('原问答的独立草稿');
  await ask('撤销的明细怎么处理？', '剔除撤销明细');
  await queueAssistantTurn(request, [{ type: 'text', text: '第三轮补充了撤销条件。' }]);
  const reopened = page.waitForResponse((r) => r.url().endsWith('/assistant/source-handoff'));
  await page.getByTestId('knowledge-turn').last().getByRole('button', { name: '继续和助手聊' }).click();
  expect((await (await reopened).json()).id).toBe(id);
  await expect(panel).toContainText('第三轮补充了撤销条件。');
  await expect(panel).toContainText('把第一轮的约束写进验收条件');
  await expect(input).toHaveValue('还没发出的草稿');
  await page.screenshot({ path: info.outputPath('knowledge-handoff-light.png'), animations: 'disabled' });
  await panel.getByRole('button', { name: /返回问答.*第 3 轮/ }).click();
  await expect(page.getByTestId('knowledge-turn').last()).toBeFocused();
  await page.reload();
  await page.getByTestId('knowledge-turn').last().getByRole('button', { name: '继续和助手聊' }).click();
  await expect(panel).toContainText('第三轮补充了撤销条件。');
  await patchSettings(request, { 'ui.theme': 'default' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'default');
  await page.screenshot({ path: info.outputPath('knowledge-handoff-dark.png'), animations: 'disabled' });
  await input.fill('换到主页也要保留的草稿');
  await page.getByRole('link', { name: '主页', exact: true }).click();
  await expect(page.getByLabel('告诉助手，或开始任务')).toHaveValue('换到主页也要保留的草稿');
  await expect(page.getByTestId('home-messages')).toContainText('第三轮补充了撤销条件。');
  await page
    .getByRole('main')
    .getByRole('button', { name: /返回问答.*第 3 轮/ })
    .click();
  await expect(page.getByTestId('knowledge-turn').last()).toBeFocused();
  await expect(panel).toHaveCount(0);
});

test('阻塞提问从抽屉交接，可编辑助手草案，返回原节点及已提交的答复', async ({ page, request }) => {
  const project = await createProject(request, null);
  await patchSettings(request, { 'ai.askOnUncertainty': true });
  await queueTurn(request, project, { title: '定位根因' }, [
    { type: 'callTool', name: 'ask_user', args: { question: '哪种退款受影响？', blocking: true } },
  ]);
  await queueTurn(request, project, { title: '定位根因' }, [submitResult('批量退款')]);
  await queueTurn(request, project, { title: '修复' }, [submitResult('已处理')]);
  await queueTurn(request, project, { agent: 'aw-reviewer' }, [passReview]);
  await startTask(page, project, '修 Bug', '修复批量退款');
  const taskId = new URL(page.url()).pathname.split('/').at(-1);
  try {
    await page.getByRole('button', { name: /^待处理\s*[1-9]/ }).click();
    const drawer = page.getByRole('dialog', { name: '待处理' });
    await queueAssistantTurn(request, [{ type: 'text', text: '仅批量退款受影响。' }]);
    await drawer
      .getByTestId('inbox-question')
      .filter({ hasText: '哪种退款受影响？' })
      .getByRole('button', { name: '交给助手' })
      .click();
    const panel = page.getByRole('complementary', { name: '应用助手' });
    await expect(drawer).toBeHidden();
    await expect(panel).toContainText('仅批量退款受影响。');
    await panel.getByRole('button', { name: '编辑节点答复' }).click();
    const draft = panel.getByLabel('给节点的答复');
    await expect(draft).toHaveValue('仅批量退款受影响。');
    await draft.fill('仅部分撤销的批量退款受影响。');
    await panel.getByRole('button', { name: '返回节点 · 定位根因' }).click();
    const openQuestion = page.getByRole('region', { name: '原节点提问' });
    await expect(openQuestion).toContainText('哪种退款受影响？');
    await expect(openQuestion.getByLabel('输入你的回答……')).toHaveValue('仅部分撤销的批量退款受影响。');
    // 关闭动画中的旧面板仍可见。等它卸载后重开，验证新面板也能恢复已编辑的答复。
    await expect(panel).toHaveCount(0);
    await openQuestion.getByRole('button', { name: '继续和助手聊' }).click();
    await expect(panel).toBeVisible();
    const toggle = panel.getByRole('button', { name: '编辑节点答复' });
    await expect(toggle).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await toggle.click();
    await expect(draft).toHaveValue('仅部分撤销的批量退款受影响。');
    await panel.getByRole('button', { name: '提交给节点' }).click();
    await expect(panel.getByText('已答复', { exact: true })).toBeVisible({ timeout: TASK_RUN_TIMEOUT_MS });
    const reviewNotice = page.getByRole('region', { name: '已经准备好，等你检查', exact: true }).filter({
      has: page.locator(`a[href="/tasks/${taskId}"]`),
    });
    await reviewNotice.getByRole('button', { name: '知道了', exact: true }).click({ timeout: TASK_RUN_TIMEOUT_MS });
    await page
      .getByRole('navigation', { name: 'Agent Workflow' })
      .getByRole('link', { name: '设置', exact: true })
      .click();
    await panel.getByRole('button', { name: '返回节点 · 定位根因' }).click();
    const source = page.getByRole('region', { name: '原节点提问' });
    await expect(page).toHaveURL(/\/tasks\/[^/]+\/nodes\/[^/?]+\?question=/);
    await expect(source).toContainText('哪种退款受影响？');
    await expect(source).toContainText('仅部分撤销的批量退款受影响。');
    await expect(panel).toHaveCount(0);
    await source.getByRole('button', { name: '继续和助手聊' }).click();
    await expect(panel).toContainText('仅批量退款受影响。');
  } finally {
    await request.post(`${API_BASE}/tasks/${taskId}/cancel`, { headers: AUTH, data: {} });
    await patchSettings(request, { 'ai.askOnUncertainty': false });
  }
});
