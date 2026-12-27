import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { listCollaborationsOp, ThemeId } from '@aw/shared';
import { type APIRequestContext, expect, type Page } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { holdReply, outline, subject } from './collaboration-samples.ts';
import { API_BASE, AUTH } from './env.ts';
import { createProject, patchSettings, queueResearchTurn, queueWriterTurn } from './helpers.ts';

const title = '订单退款流程改造';
const task = '完善退款回调与状态同步';
const independent = '独立创建的对账单检查';

async function openGroup(page: Page, request: APIRequestContext, ownConversation: (id: string) => void) {
  const project = await createProject(request, null);
  writeFileSync(join(project.repoPath, '说明.md'), '项目约定\n退款资料来自第二行。\n');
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
  await form.getByLabel('需求', { exact: true }).fill(task);
  const transfer = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/assistant/task-transfers'));
  await form.getByRole('button', { name: '保存草稿' }).click();
  const { workflowId } = (await transfer).postDataJSON().task;
  const detail = page.getByRole('complementary', { name: '任务详情' });
  await expect(detail).toContainText(task);
  await post('/tasks', { projectId: project.id, workflowId, requirement: independent, start: false });
  await tab.click();
  await expect(panel.getByRole('region')).toHaveCount(1);
  await expect(panel.getByRole('region', { name: '进行中' })).toContainText(task);

  // 两个目标完全相同的真实委派按各自 ID 计数，已结束的问答失败也保留。
  const children = new Map<string, string>();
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
    const { childId } = await response.json();
    children.set(childId, result);
    ownConversation(childId);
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
    await expect(groups.getByTestId('work-title')).toHaveCount(5);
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
  const rail = page.getByRole('complementary', { name: '项目与会话' });
  const tree = rail.getByTestId('related-work');
  const ownerButton = rail.getByRole('button', { name: title, exact: true });
  await expect(tree.getByRole('button', { name: /退款链路分析.*子会话/ })).toHaveCount(2);
  await expect(tree.getByRole('button', { name: /退款表与订单表如何关联/ })).toHaveCount(1);
  await expect(tree.getByRole('button', { name: /退款流程说明.*PPT/ })).toHaveCount(1);
  await expect(tree.getByRole('button', { name: /完善退款回调与状态同步/ })).toHaveCount(1);
  await expect(tree.getByRole('button', { name: '更多工作操作' })).toHaveCount(5);
  await expect(tree).not.toContainText(independent);
  const summary = await request.get(`${API_BASE}/assistant/collaborations?id=${id}`, { headers: AUTH });
  const items = listCollaborationsOp.output.parse(await summary.json()).items;
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  const ppt = items.find((item) => item.kind === 'deck');
  const branch = rail.getByRole('button', { name: /订单退款流程改造 的 5 项工作/ });

  const ui = { input, ownerButton, branch, tree, panel, tab, more, detail, launch };
  return { project, id, post, items, children, ppt, check, ui };
}

test('从协作树打开五项原件，在两个同名子会话和原讨论之间保留各自草稿', async ({
  page,
  request,
  ownConversation,
}, info) => {
  const { items, ppt, ui } = await openGroup(page, request, ownConversation);
  const { input, ownerButton, branch, tree, panel } = ui;
  await input.fill('等我看完原文再讨论。');
  const side = page.getByRole('complementary', { name: '应用助手' });
  const opened = new Set<string>();
  for (const row of await tree.getByRole('button', { name: /子会话|PPT|开发任务|知识问答/ }).all()) {
    await row.click();
    await expect(tree.locator('[aria-current="page"]')).toHaveCount(1);
    const url = new URL(page.url());
    if (url.pathname === '/') {
      expect(url.searchParams.get('original')).toBe('true');
      opened.add('child/' + url.searchParams.get('conversation'));
      await input.fill('只发给子会话的草稿');
      await page.getByRole('button', { name: '问主助手' }).click();
      await expect(side.getByTestId('assistant-recipient')).toContainText(title);
      await expect(side.getByLabel('发给助手的消息')).toHaveValue('等我看完原文再讨论。');
      await expect(input).toHaveValue('只发给子会话的草稿');
      await expect(page).toHaveURL(url.href);
      await side.getByRole('button', { name: /移除引用 委派结果/ }).click();
    } else opened.add(url.pathname);
    await ownerButton.click();
    await expect(side).not.toBeVisible();
    await expect(input).toHaveValue('等我看完原文再讨论。');
    await expect(panel).toBeVisible();
  }
  expect(opened).toEqual(
    new Set(
      items.map((item) =>
        item.kind === 'delegation'
          ? 'child/' + item.childId
          : (item.kind === 'task' ? '/tasks/' : item.kind === 'deck' ? '/ppt/' : '/knowledge/') + item.id,
      ),
    ),
  );
  await branch.click();
  await expect(branch).toContainText('待处理');
  await expect(branch).not.toHaveAttribute('data-live');
  await panel.getByRole('button', { name: /退款流程说明.*PPT/ }).click();
  await expect(page).toHaveURL(new RegExp(`/ppt/${ppt?.id}`));
  await expect(tree.locator('[aria-current="page"]')).toContainText(subject);
  await page.getByRole('link', { name: '返回原讨论' }).click();
  await expect(input).toHaveValue('等我看完原文再讨论。');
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
});

test('本会话的五项协作按状态分组，任务中心打开独立任务不改变归属', async ({ page, request, ownConversation }) => {
  const { project, id, post, items, children, ppt, check, ui } = await openGroup(page, request, ownConversation);
  const { input, ownerButton, branch, tree, panel, tab, more, detail, launch } = ui;
  // 只给选中的子会话留草稿，后面从消息链接回去时核对原 ID 和原文。
  await tree
    .getByRole('button', { name: /退款链路分析.*子会话/ })
    .first()
    .click();
  await expect(page).toHaveURL((url) => url.searchParams.get('original') === 'true');
  const childId = new URL(page.url()).searchParams.get('conversation');
  const linkedTask = items.find((item) => item.kind === 'task');
  const investigation = items.find((item) => item.kind === 'delegation' && item.childId === childId);
  if (investigation?.kind !== 'delegation') throw new Error('Missing delegation');
  const result = children.get(investigation.childId);
  if (!result) throw new Error('Missing expected result');
  await input.fill('只发给子会话的草稿');
  await ownerButton.click();
  await input.fill('等我看完原文再讨论。');
  // 工作与文件沿用一个输入框。中文输入法确认候选时不能提前选中工作或发言。
  const row = panel.getByTestId('work-row').filter({ hasText: task });
  await row.getByRole('button', { name: '更多工作操作' }).click();
  await row.getByRole('button', { name: '引用到对话' }).click();
  const chips = page.getByRole('group', { name: '讨论引用' });
  await expect(chips).toContainText(task);
  await expect(input).toHaveValue('等我看完原文再讨论。');
  await input.fill('核对 @退款流程说明');
  const suggestion = page.getByRole('option', { name: /PPT.*退款流程说明/ });
  await expect(suggestion).toBeVisible();
  await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  await expect(input).toHaveValue('核对 @退款流程说明');
  await expect(chips.getByRole('button')).toHaveCount(1);
  await input.press('Enter');
  await expect(chips.getByRole('button')).toHaveCount(2);
  await chips.getByRole('button', { name: new RegExp(task) }).click();
  await input.fill('看看第二行 @说明.md:2-2');
  await page.getByRole('option', { name: '说明.md' }).click();
  await expect(page.getByRole('button', { name: '移除引用 说明.md:2-2' })).toBeVisible();
  await post('/dev/fake-opencode/scripts', {
    match: { agent: 'aw-development-plan', directory: project.repoPath },
    // 实机回复中出现过路径和参数互换的站内链接，两个同名子会话只能按原始 ID 定位。
    steps: [
      {
        type: 'text',
        text: `已对照原文件和文稿。见 \`/ppt/${ppt?.id}\`、[原任务](/?task=${linkedTask?.id})和[原会话](/conversation=${investigation.childId}&original=true)`,
      },
    ],
  });
  const reply = await holdReply(page, API_BASE + '/assistant/conversations/' + id + '/messages');
  const sent = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/' + id + '/messages'));
  await input.press('ControlOrMeta+Enter');
  expect((await sent).postDataJSON()).toMatchObject({
    text: '看看第二行',
    workRefs: [{ kind: 'deck', id: ppt?.id }],
    workspaceFiles: [{ path: '说明.md', lines: { from: 2, to: 2 } }],
  });
  try {
    await reply.received;
    await expect(page.getByTestId('home-messages')).toContainText('已对照原文件和文稿。');
    await expect(page.getByTestId('home-messages').getByRole('link', { name: `/ppt/${ppt?.id}` })).toHaveAttribute(
      'href',
      `/ppt/${ppt?.id}`,
    );
    await input.fill('这是下一轮要问的。');
    const conversationLink = page.getByTestId('home-messages').getByRole('link', { name: '原会话' });
    await expect(conversationLink).toContainText('退款链路分析');
    await expect(conversationLink).toContainText(project.name);
    await conversationLink.click();
    await expect(page.getByTestId('home-messages')).toContainText(result);
    expect(new URL(page.url()).searchParams.get('conversation')).toBe(investigation.childId);
    await expect(input).toHaveValue('只发给子会话的草稿');
  } finally {
    reply.release();
  }
  await ownerButton.click();
  await expect(chips).toHaveCount(0);
  await expect(page.getByRole('button', { name: '移除引用 说明.md:2-2' })).toHaveCount(0);
  await expect(input).toHaveValue('这是下一轮要问的。');
  await page
    .getByTestId('home-messages')
    .getByRole('link', { name: new RegExp(task) })
    .click();
  await expect(page).toHaveURL((url) => url.pathname === `/tasks/${linkedTask?.id}`);
  await ownerButton.click();
  await expect(input).toHaveValue('这是下一轮要问的。');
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
  await tasks.getByRole('button', { name: independent + ' ' + project.name }).click();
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

  await page.setViewportSize({ width: 1500, height: 900 });
  await expect(
    await request.delete(API_BASE + '/assistant/conversations/' + investigation.childId, { headers: AUTH }),
  ).toBeOK();
  await page.reload();
  await expect(tree.getByRole('button', { name: /退款链路分析.*子会话/ })).toHaveCount(1);
  await tree.getByRole('button', { name: /退款链路分析.*委派结果/ }).click();
  await expect(page.getByRole('complementary', { name: '子智能体' })).toContainText(result);
  await expect(branch).toHaveAttribute('aria-expanded', 'true');
});
