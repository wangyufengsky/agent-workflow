import { type AssistantConfirmationDTO, ServerEventType, ThemeId } from '@aw/shared';
import { type APIRequestContext, expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { openBeside } from './collaboration-samples.ts';
import { API_BASE, AUTH } from './env.ts';
import {
  appTool,
  createProject,
  deferredAppTool,
  type FakeStep,
  passReview,
  patchSettings,
  queueAssistantTurn,
  queueTurn,
  submitResult,
  TASK_RUN_TIMEOUT_MS,
} from './helpers.ts';

async function bugfix(request: APIRequestContext) {
  const flows = await request.get(`${API_BASE}/workflows`, { headers: AUTH });
  await expect(flows).toBeOK();
  const { items }: { items: { key: string; id: string }[] } = await flows.json();
  const workflow = items.find((w) => w.key === 'bugfix');
  if (!workflow) throw new Error('Missing bugfix workflow');
  return workflow.id;
}

test('同轮两次确认合并，手动展开不受迟到的结果影响，刷新后仍可查阅', async ({ page, request }, info) => {
  const project = await createProject(request, null);
  const requirement = '补充退款状态校验';
  const draft = { projectId: project.id, workflowId: await bugfix(request), requirement, start: false };
  const saved = await (await request.get(`${API_BASE}/settings`, { headers: AUTH })).json();
  const release = Promise.withResolvers<void>();
  try {
    await patchSettings(request, { 'assistant.alwaysAllow': [], 'ui.theme': ThemeId.Codex });
    await queueAssistantTurn(request, [
      deferredAppTool('tasks_create', draft),
      deferredAppTool('projects_update', { id: project.id, checkCommand: 'npm test' }),
      { type: 'text', text: '另一个任务 T-88 仅供参考。' },
    ]);
    await queueAssistantTurn(request, [{ type: 'text', text: '草稿已保存。' }]);
    await queueAssistantTurn(request, [{ type: 'text', text: '已更新检查命令。' }]);
    await page.goto(`/?assistantProjectId=${project.id}`);
    const input = page.getByLabel('告诉助手，或开始任务');
    const stream = page.getByTestId('home-messages');
    const cards = stream.getByTestId('confirmation-card');
    const history = stream.locator('summary').filter({ hasText: '查看执行过程' });
    const task = stream.getByTestId('entity-card');
    await input.fill('保存草稿并设置检查命令');
    await input.press('Enter');
    await expect(cards).toHaveCount(2);
    await expect(stream).toContainText('另一个任务 T-88 仅供参考。');
    await expect(task).toHaveCount(0);
    await expect(history).toHaveCount(0);
    await expect(cards.first()).toContainText(project.name);
    await expect(cards.first()).toContainText(requirement);
    await page.screenshot({ path: info.outputPath('approval.png'), animations: 'disabled' });
    const approve = (text: string) =>
      cards.filter({ hasText: text }).getByRole('button', { name: '确认', exact: true }).click();
    await approve(requirement);
    await expect(stream).toContainText('草稿已保存。');
    await expect(task).toHaveCount(1);
    await expect(task).toContainText('草稿');
    await expect(task).toContainText(requirement);
    await expect(task.getByRole('progressbar')).toHaveCount(0);
    await expect(cards.filter({ visible: true })).toHaveCount(1);
    await history.click();
    await expect(cards.first()).toContainText('已执行');
    await expect(cards.first()).toBeVisible();
    // 保留真实 SSE 顺序，只把第二次确认的 HTTP 回执留到下一轮回复之后。
    const received = Promise.withResolvers<void>();
    await page.route('**/assistant/confirmations/*/confirm', async (route) => {
      const response = await route.fetch();
      received.resolve();
      await release.promise;
      await route.fulfill({ response });
    });
    const late = page.waitForResponse((r) => r.url().endsWith('/confirm'));
    await approve('npm test');
    await received.promise;
    await expect(stream).toContainText('已更新检查命令。');
    await expect(history).toHaveCount(1);
    await expect(cards.filter({ visible: true, hasText: '已执行' })).toHaveCount(2);
    release.resolve();
    expect((await late).ok()).toBe(true);
    await expect(cards.filter({ visible: true })).toHaveCount(2);
    await page.reload();
    await expect(history).toBeVisible();
    await expect(cards.filter({ visible: true })).toHaveCount(0);
    await expect(task).toHaveCount(1);
    await history.press('Enter');
    await expect(cards.filter({ visible: true, hasText: '已执行' })).toHaveCount(2);
    await expect(cards.filter({ hasText: 'npm test' })).toBeVisible();
    const hit = await stream
      .locator('[data-message-key]')
      .filter({ hasText: 'npm test' })
      .first()
      .getAttribute('data-message-key');
    if (!hit) throw new Error('Missing confirmation source');
    const original = new URL(page.url());
    original.searchParams.set('original', 'true');
    original.searchParams.set('hit', hit);
    await page.goto(original.href);
    await expect(cards.filter({ hasText: 'npm test' })).toBeInViewport();
    await expect(stream.locator('[data-message-key]:focus')).toContainText('已执行');

    // 两次操作确实已执行。只移除最终回执，保留创建时同事务写入的产物关联。
    await page.route('**/assistant/conversations/*/confirmations', async (route) => {
      const response = await route.fetch();
      const { items }: { items: AssistantConfirmationDTO[] } = await response.json();
      await route.fulfill({ response, json: { items: items.map((item) => ({ ...item, result: null })) } });
    });
    await page.setViewportSize({ width: 1500, height: 900 });
    await page.reload();
    await expect(cards).toHaveCount(2);
    await expect(cards.filter({ hasText: 'npm test' })).toContainText('执行结果未知');
    await expect(cards.getByRole('button', { name: '确认', exact: true })).toHaveCount(0);
    await expect(cards.filter({ hasText: '正在执行' })).toHaveCount(0);
    await expect(task).toHaveCount(1);
    const locate = cards.filter({ hasText: requirement }).getByRole('button', { name: '查看已创建的任务' });
    await expect(locate).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('data-theme', ThemeId.Codex);
    await page.screenshot({ path: info.outputPath('interrupted.png'), animations: 'disabled' });
    await page.setViewportSize({ width: 1024, height: 700 });
    await patchSettings(request, { 'ui.theme': ThemeId.Default });
    await expect(page.locator('html')).toHaveAttribute('data-theme', ThemeId.Default);
    await expect(locate).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: info.outputPath('interrupted-dark.png'), animations: 'disabled' });
    await locate.click();
    await expect(page.getByRole('complementary', { name: '任务详情' })).toContainText(requirement);
  } finally {
    release.resolve();
    await patchSettings(request, {
      'assistant.alwaysAllow': saved['assistant.alwaysAllow'],
      'ui.theme': saved['ui.theme'],
    });
  }
});

test('拒绝和执行失败留在原处，连接恢复后仍有原因和原始参数', async ({ page, request }) => {
  const project = await createProject(request, null);
  const saved = await (await request.get(`${API_BASE}/settings`, { headers: AUTH })).json();
  try {
    await patchSettings(request, { 'assistant.alwaysAllow': [] });
    await queueAssistantTurn(request, [
      deferredAppTool('projects_update', { id: project.id, checkCommand: 'npm run lint' }),
      deferredAppTool('projects_update', { id: project.id, checkCommand: 'npm run format' }),
      { type: 'text', text: '请分别批准检查命令。' },
    ]);
    await queueAssistantTurn(request, [{ type: 'text', text: '已取消第一项。' }]);
    await queueAssistantTurn(request, [{ type: 'text', text: '项目已删除，第二项无法执行。' }]);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Network.enable');
    const running = Promise.withResolvers<AssistantConfirmationDTO>();
    cdp.on('Network.eventSourceMessageReceived', ({ eventName, data }) => {
      if (eventName !== ServerEventType.AssistantConfirmation) return;
      const event: AssistantConfirmationDTO = JSON.parse(data);
      if (event.status === 'confirmed' && !event.result && event.input.id === project.id) running.resolve(event);
    });
    await page.goto('/?assistant=true');
    const input = page.getByLabel('告诉助手，或开始任务');
    await input.fill('调整两条检查命令');
    await input.press('Enter');
    const stream = page.getByTestId('home-messages');
    const first = stream.getByTestId('confirmation-card').filter({ hasText: 'npm run lint' });
    const second = stream.getByTestId('confirmation-card').filter({ hasText: 'npm run format' });
    await first.getByRole('button', { name: '取消' }).click();
    await expect(first).toContainText('本次操作没有执行');
    await expect(stream).toContainText('已取消第一项。');
    await expect(await request.delete(`${API_BASE}/projects/${project.id}`, { headers: AUTH })).toBeOK();
    await second.getByRole('button', { name: '确认', exact: true }).click();
    await expect(second).toContainText('执行失败');
    await expect(second).toContainText('这个项目不存在或已被删除');
    // 历史首读回放真实 SSE 的执行中记录。断开第一条流，重连后从后端重读最终结果。
    const mid = await running.promise;
    await cdp.detach();
    const disconnect = Promise.withResolvers<void>();
    const intercepted = Promise.withResolvers<void>();
    let initial = true;
    await page.route(
      (url) => url.pathname === '/api/v1/events',
      async (route) => {
        if (!initial) return route.continue();
        intercepted.resolve();
        await disconnect.promise;
        await route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': disconnected\n\n' });
      },
    );
    await page.route('**/assistant/conversations/*/confirmations', async (route) => {
      if (!initial) return route.continue();
      const response = await route.fetch();
      const { items }: { items: AssistantConfirmationDTO[] } = await response.json();
      await route.fulfill({ response, json: { items: items.map((item) => (item.id === mid.id ? mid : item)) } });
    });
    await page.reload();
    try {
      const executing = stream.getByTestId('confirmation-card').filter({ hasText: '正在执行' });
      await expect(executing).toBeVisible();
      await expect(executing).not.toContainText('npm run format');
      await expect(executing.getByRole('button')).toHaveCount(0);
      await expect(first).toBeVisible();
      await intercepted.promise;
    } finally {
      initial = false;
      disconnect.resolve();
    }
    await expect(second).toContainText('这个项目不存在或已被删除');
    await expect(first).toBeVisible();
    await expect(second).toBeVisible();
    await expect(stream.getByText('查看执行过程')).toHaveCount(0);
  } finally {
    await patchSettings(request, { 'assistant.alwaysAllow': saved['assistant.alwaysAllow'] });
  }
});

test('模型创建任务后原卡显示真实问题和进度，处理后更新，不因后续正文再创建卡片', async ({ page, request }, info) => {
  const project = await createProject(request, null);
  const question = '部分退款时是否同步积分？';
  const requirement = '修正部分退款时的积分返还';
  const saved = await (await request.get(`${API_BASE}/settings`, { headers: AUTH })).json();
  try {
    await patchSettings(request, { 'assistant.alwaysAllow': ['tasks.create'], 'ai.askOnUncertainty': true });
    await queueTurn(request, project, { title: '定位根因' }, [
      { type: 'callTool', name: 'ask_user', args: { question, blocking: true } },
    ]);
    await queueTurn(request, project, { title: '定位根因' }, [submitResult('同意按比例返还积分')]);
    await queueTurn(request, project, { title: '修复' }, [submitResult('已核对退款金额')]);
    await queueTurn(request, project, { agent: 'aw-reviewer' }, [passReview]);
    await queueAssistantTurn(request, [
      deferredAppTool('tasks_create', { projectId: project.id, workflowId: await bugfix(request), requirement }),
      { type: 'text', text: '任务已建立。' },
    ]);
    await page.setViewportSize({ width: 1500, height: 900 });
    await page.goto(`/?assistantProjectId=${project.id}`);
    const input = page.getByLabel('告诉助手，或开始任务');
    await input.fill('请修复积分计算');
    await input.press('Enter');
    const stream = page.getByTestId('home-messages');
    const card = stream.getByTestId('entity-card');
    await expect(card).toContainText(question, { timeout: TASK_RUN_TIMEOUT_MS });
    const history = stream.locator('summary').filter({ hasText: '查看执行过程' });
    await expect(history).toBeVisible();
    await expect(stream.getByTestId('assistant-action')).toBeHidden();
    await expect(card).toContainText('定位根因');
    await expect(card).toContainText(requirement);
    const progress = card.getByRole('progressbar');
    await expect(progress).toHaveAttribute('aria-valuemax', '2');
    await expect(progress).toHaveAttribute('aria-valuenow', '0');
    const origin = await card.elementHandle();
    await page
      .getByRole('region', { name: '有件事需要你处理' })
      .filter({ hasText: question })
      .getByRole('button', { name: '知道了' })
      .click();
    await page.screenshot({ path: info.outputPath('blocked-task.png'), animations: 'disabled' });
    const requestLink = card.getByRole('link', { name: '查看原请求' });
    await expect(requestLink).toHaveAttribute('href', /\/tasks\/[^/]+\/nodes\/[^?]+\?question=.+/);
    const node = (await requestLink.getAttribute('href'))?.split('?')[0];
    await card.getByLabel('输入你的回答……').fill('请按比例返还');
    await card.getByRole('button', { name: '提交', exact: true }).click();
    await expect(card).not.toContainText(question);
    await expect(progress).toHaveAttribute('aria-valuenow', '2', { timeout: TASK_RUN_TIMEOUT_MS });
    await expect(card).toContainText('已完成 2 / 2 步');
    expect(await origin.evaluate((el) => el.isConnected)).toBe(true);
    await queueAssistantTurn(request, [{ type: 'text', text: `我查到你提到的任务是「${requirement}」。` }]);
    await input.fill('重复一下任务名');
    await input.press('Enter');
    await expect(stream).toContainText('我查到你提到的任务');
    await expect(card).toHaveCount(1);
    await queueAssistantTurn(request, [{ type: 'text', text: `查看[**首步**](${node})。` }]);
    await input.fill('给我首步的链接');
    await input.press('Enter');
    const link = stream.getByRole('link', { name: /首步/ });
    await expect(link).toContainText('步骤 · 定位根因');
    await expect(link.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '2');
    await expect(link.locator(':not(span)')).toHaveCount(0);
    await link.click();
    await expect(page).toHaveURL((url) => url.pathname === node);
    await expect(page.getByTestId('node-page')).toContainText('定位根因');
  } finally {
    await patchSettings(request, {
      'assistant.alwaysAllow': saved['assistant.alwaysAllow'],
      'ai.askOnUncertainty': saved['ai.askOnUncertainty'],
    });
  }
});

test('委派行随子会话的授权请求更新，处理后可以复查当时的权限范围', async ({ request, page, ownConversation }) => {
  const project = await createProject(request, null);
  const created = await request.post(`${API_BASE}/assistant/development/conversations`, {
    headers: AUTH,
    data: { projectId: project.id, kind: 'direct', agentId: 'build', permissionMode: 'ask' },
  });
  await expect(created).toBeOK();
  const { id }: { id: string } = await created.json();
  ownConversation(id);
  const queue = async (steps: FakeStep[], directory?: string) => {
    await expect(
      await request.post(`${API_BASE}/dev/fake-opencode/scripts`, {
        headers: AUTH,
        data: { match: { agent: 'aw-development-build', directory }, steps },
      }),
    ).toBeOK();
  };
  await queue(
    [
      // 旧会话已在途的请求继续按原入口关联权限卡。新建委派见 assistant-collaboration。
      appTool('delegate_work', { goal: '完善退款说明', expected: '列出改动', role: 'build', isolated: true }),
      { type: 'text', text: '请批准委派。' },
    ],
    project.repoPath,
  );
  await queue([{ type: 'text', text: '委派已开始。' }], project.repoPath);
  await queue([
    { type: 'permission', permission: 'edit', patterns: ['docs/refunds.md'] },
    { type: 'text', text: '退款说明已更新。' },
  ]);
  await page.goto(`/?conversation=${id}`);
  const input = page.getByLabel('告诉助手，或开始任务');
  await input.fill('委派修改说明');
  await input.press('Enter');
  const stream = page.getByTestId('home-messages');
  await stream.getByTestId('confirmation-card').getByRole('button', { name: '确认', exact: true }).click();
  const row = stream.getByRole('button', { name: '子智能体 · 1 项' });
  await expect(row).toBeVisible();
  const jobs = await request.get(`${API_BASE}/assistant/conversations/${id}/delegations`, { headers: AUTH });
  await expect(jobs).toBeOK();
  const { items }: { items: { childId: string }[] } = await jobs.json();
  for (const job of items) ownConversation(job.childId);
  await expect(row).toHaveAccessibleDescription('待处理');
  const job = stream.getByRole('listitem').filter({ hasText: '完善退款说明' });
  await expect(job.getByRole('button', { name: '更多工作操作' })).toBeVisible();
  await expect(job).toContainText('待处理 1');
  await row.click();
  await openBeside(
    page.getByRole('complementary', { name: '协作' }).getByTestId('work-row').filter({ hasText: '完善退款说明' }),
  );
  await page.getByRole('link', { name: '处理子会话请求' }).click();
  await expect(stream.getByLabel('助手请求权限')).toContainText('docs/refunds.md');
  await stream.getByRole('button', { name: '允许一次' }).click();
  await expect(stream).toContainText('退款说明已更新。');
  await page.reload();
  await stream.getByText('查看历史授权请求').click();
  await expect(stream.getByText(/docs\/refunds.md/)).toBeVisible();
  await expect(stream.getByRole('button', { name: '允许一次' })).toHaveCount(0);
  await page.goto(`/?conversation=${id}`);
  await expect(row).toHaveAccessibleDescription('已完成');
});
