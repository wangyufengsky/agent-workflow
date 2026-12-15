import { join } from 'node:path';
import { MCP_ASSISTANT_TOOL_PREFIX } from '@aw/shared';
import { expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import { appTool, createProject, queueAssistantTurn } from './helpers.ts';

test('助手历史里的异常工具参数仍可查看，打开会话后可直接切换和新建对话', async ({ page, request }) => {
  const project = await createProject(request, null);
  await queueAssistantTurn(request, [
    {
      type: 'tool',
      tool: `${MCP_ASSISTANT_TOOL_PREFIX}tasks_create`,
      input: { functionalTest: { writes: 'POST' }, workflowId: null, legacyField: '旧参数' },
      output: 'Invalid input',
    },
    { type: 'text', text: '这一条消息仍可阅读。' },
  ]);
  await page.goto(`/?projectId=${project.id}`);
  const input = page.getByRole('textbox', { name: '告诉助手，或开始任务' });
  await input.fill('查看测试任务');
  await input.press('ControlOrMeta+Enter');
  await expect(page).toHaveURL(/[?&]conversation=/);
  const history = page.url();
  await page.goto('/settings');
  await page.goto(history);
  const stream = page.getByTestId('home-messages');
  await expect(stream).toContainText('这一条消息仍可阅读。');
  const action = stream.getByTestId('assistant-action');
  await action.locator('summary').click();
  await expect(action).toContainText('旧参数');
  await expect(action).toContainText('POST');
  await expect(action).toContainText('null');
  await page.getByRole('link', { name: '设置', exact: true }).click();
  await page.keyboard.press('ControlOrMeta+j');
  const panel = page.getByRole('complementary', { name: '应用助手' });
  await expect(panel).toContainText('这一条消息仍可阅读。');
  await panel.getByRole('button', { name: '新对话', exact: true }).click();
  await expect(panel.getByRole('heading', { name: '有什么可以帮你？' })).toBeVisible();
});

test('一张历史确认卡片报错，可切换会话并在原处重试', async ({ page, request }) => {
  const project = await createProject(request, null);
  await queueAssistantTurn(request, [{ type: 'text', text: '另一个对话正常。' }]);
  await page.goto(`/?projectId=${project.id}`);
  const input = page.getByRole('textbox', { name: '告诉助手，或开始任务' });
  await input.fill('正常对话');
  await input.press('ControlOrMeta+Enter');
  await expect(page.getByTestId('home-messages')).toContainText('另一个对话正常。');
  const healthy = new URL(page.url()).searchParams.get('conversation');
  await page.getByRole('button', { name: '新对话', exact: true }).click();

  await queueAssistantTurn(request, [
    appTool('projects_update', { id: project.id, checkCommand: 'npm test' }),
    { type: 'text', text: '请核对这个修改。' },
  ]);
  await input.fill('检查修改');
  await input.press('ControlOrMeta+Enter');
  const stream = page.getByTestId('home-messages');
  await expect(stream.getByTestId('confirmation-card')).toBeVisible();
  const affected = new URL(page.url()).searchParams.get('conversation');
  const confirmations = `**/assistant/conversations/${affected}/confirmations`;
  // 旧版本留下的卡片仍符合 API 契约，但当前版本无法渲染其操作。
  const response = await request.get(`${API_BASE}/assistant/conversations/${affected}/confirmations`, {
    headers: AUTH,
  });
  expect(response.ok()).toBe(true);
  const { items } = await response.json();
  const legacy = items.map((item: object) => ({ ...item, operationId: 'removed.operation' }));
  await page.route(confirmations, (route) => route.fulfill({ json: { items: legacy } }));
  await page.reload();
  await expect(stream.getByRole('alert')).toContainText('这条消息暂时无法显示');
  await expect(stream).toContainText('请核对这个修改。');
  await page.getByRole('button', { name: '切换对话' }).click();
  await page.getByTestId(`conversation-${healthy}`).click();
  await expect(stream).toContainText('另一个对话正常。');
  await page.getByRole('button', { name: '切换对话' }).click();
  await page.getByTestId(`conversation-${affected}`).click();
  await expect(stream.getByRole('alert')).toBeVisible();
  await page.unroute(confirmations);
  await stream.getByRole('button', { name: '重试' }).click();
  await expect(stream.getByTestId('confirmation-card')).toBeVisible();
  await expect(stream.getByRole('alert')).toHaveCount(0);
});

test('旧确认卡片报错后收到新状态，原位显示取消结果，不要求用户再试或重载', async ({ page, request }) => {
  const project = await createProject(request, null);
  await queueAssistantTurn(request, [
    appTool('projects_update', { id: project.id, checkCommand: 'npm test' }),
    { type: 'text', text: '等待确认后执行。' },
  ]);
  await page.goto('/?projectId=' + project.id);
  const input = page.getByRole('textbox', { name: '告诉助手，或开始任务' });
  await input.fill('检查修改');
  await input.press('ControlOrMeta+Enter');
  const stream = page.getByTestId('home-messages');
  const card = stream.getByTestId('confirmation-card');
  await expect(card).toBeVisible();
  const id = new URL(page.url()).searchParams.get('conversation');
  const path = '/assistant/conversations/' + id + '/confirmations';
  const result = await request.get(API_BASE + path, { headers: AUTH });
  await expect(result).toBeOK();
  const { items } = await result.json();
  expect(items).toHaveLength(1);
  await page.route('**' + path, (route) =>
    route.fulfill({ json: { items: [{ ...items[0], operationId: 'removed.operation' }] } }),
  );
  await page.reload();
  await expect(stream.getByRole('alert')).toContainText('这条消息暂时无法显示');
  await page.unroute('**' + path);
  await expect(
    await request.post(API_BASE + '/assistant/confirmations/' + items[0].id + '/cancel', { headers: AUTH }),
  ).toBeOK();
  await expect(card).toContainText('已取消');
  await expect(stream.getByRole('alert')).toHaveCount(0);
  await expect(stream).toContainText('等待确认后执行。');
});

test('打开会话时整页加载失败，恢复后可直接返回主页', async ({ page, request }) => {
  await createProject(request, null);
  const settings = '**/api/v1/settings';
  await page.route(settings, (route) => route.abort('failed'));
  await page.goto('/?conversation=unavailable');
  await expect(page.getByRole('alert')).toBeVisible();
  const documentStart = await page.evaluate(() => performance.timeOrigin);
  await page.unroute(settings);
  await page.getByRole('link', { name: '返回主页' }).click({ timeout: 5000 });
  await expect(page.getByRole('textbox', { name: '告诉助手，或开始任务' })).toBeVisible();
  await expect(page.getByRole('link', { name: '设置', exact: true })).toBeVisible();
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentStart);
});

test('长对话直接打开最新回复，补读历史和收到新消息都保留阅读位置', async ({ page, request }) => {
  const project = await createProject(request, null);
  await queueAssistantTurn(request, [{ type: 'text', text: '最初的回复' }]);
  await page.goto(`/?projectId=${project.id}`);
  const input = page.getByRole('textbox', { name: '告诉助手，或开始任务' });
  await input.fill('最初的问题');
  await input.press('ControlOrMeta+Enter');
  await expect(page.getByText('最初的回复', { exact: true })).toBeVisible();
  const history = page.url();
  const id = new URL(history).searchParams.get('conversation');
  const url = `${API_BASE}/assistant/conversations/${id}`;
  await page.goto('/settings');
  const send = async (n: number) => {
    await queueAssistantTurn(request, [{ type: 'text', text: `已回答第 ${n} 题。` }]);
    await expect(
      await request.post(`${url}/messages`, {
        headers: AUTH,
        data: { text: `第 ${n} 题`, context: { page: 'home', params: {} } },
      }),
    ).toBeOK();
    await expect.poll(async () => (await (await request.get(url, { headers: AUTH })).json()).busy).toBe(false);
  };
  for (let n = 1; n <= 18; n++) await send(n);

  await page.goto(history);
  const stream = page.getByTestId('home-messages');
  await expect(stream.getByText('已回答第 18 题。', { exact: true })).toBeInViewport();
  await expect(stream.getByText('最初的问题', { exact: true })).toHaveCount(0);
  const previews = process.env.AW_ASSISTANT_HISTORY_SCREENSHOTS;
  if (previews) await page.screenshot({ path: join(previews, 'assistant-latest.png'), animations: 'disabled' });
  const older = stream.getByRole('button', { name: '加载更早的消息' });
  await older.scrollIntoViewIfNeeded();
  const anchor = stream.getByTestId('assistant-user-message').first();
  const original = stream.getByText(await anchor.innerText(), { exact: true });
  const top = () => original.evaluate((element) => element.getBoundingClientRect().top);
  const before = await top();
  if (previews) {
    await expect(stream.getByRole('button', { name: /回到最新/ })).toBeVisible();
    await page.screenshot({ path: join(previews, 'assistant-history.png'), animations: 'disabled' });
  }
  await older.click();
  await expect(stream.getByText('第 10 题', { exact: true })).toBeAttached();
  await expect.poll(async () => Math.abs((await top()) - before)).toBeLessThan(2);
  await send(19);
  await expect(stream.getByText('已回答第 19 题。', { exact: true })).toBeAttached();
  await expect.poll(async () => Math.abs((await top()) - before)).toBeLessThan(2);
  // 离开时读到的消息已在第二页。后台继续收到回复后，返回应自动补页并恢复到原处。
  await page.getByRole('link', { name: '设置', exact: true }).click();
  await expect(page).toHaveURL(/settings/);
  await send(20);
  await page.getByRole('button', { name: '返回对话' }).click();
  await expect(original).toBeInViewport();
  await expect.poll(async () => Math.abs((await top()) - before)).toBeLessThan(2);
  await expect(stream.getByText('已回答第 20 题。', { exact: true })).not.toBeInViewport();
  await older.click();
  await expect(stream.getByText('最初的问题', { exact: true })).toBeAttached();
  await expect(older).toHaveCount(0);
  await stream.getByRole('button', { name: /回到最新/ }).click();
  await expect(stream.getByText('已回答第 20 题。', { exact: true })).toBeInViewport();

  await page.getByRole('link', { name: '设置', exact: true }).click();
  await page.keyboard.press('ControlOrMeta+j');
  const panel = page.getByRole('complementary', { name: '应用助手' });
  await expect(panel.getByText('已回答第 20 题。', { exact: true })).toBeInViewport();
  await expect(panel.getByTestId('assistant-messages').getByText('最初的问题', { exact: true })).toHaveCount(0);
});
