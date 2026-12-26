import { join } from 'node:path';
import { AssistantToolName as Tool } from '@aw/shared';
import { type APIRequestContext, expect, type Page } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import { appTool, createProject, type FakeStep, patchSettings, queueAssistantTurn } from './helpers.ts';

async function project(request: APIRequestContext, name: string) {
  const repo = await createProject(request, null);
  await expect(await request.patch(`${API_BASE}/projects/${repo.id}`, { headers: AUTH, data: { name } })).toBeOK();
  return repo;
}

async function send(page: Page, text: string) {
  const input = page.getByRole('textbox', { name: '告诉助手，或开始任务' });
  await input.fill(text);
  await input.press('ControlOrMeta+Enter');
}

async function capture(page: Page, name: string) {
  const dir = process.env.AW_ASSISTANT_HISTORY_SCREENSHOTS;
  if (dir) await page.screenshot({ path: join(dir, `${name}.png`), animations: 'disabled' });
}

async function queueChild(request: APIRequestContext, directory: string, steps: FakeStep[]) {
  await expect(
    await request.post(`${API_BASE}/dev/fake-opencode/scripts`, {
      headers: AUTH,
      data: { match: { agent: 'aw-development-readonly', directory }, steps },
    }),
  ).toBeOK();
}

async function completedDelegation(page: Page, request: APIRequestContext, ownConversation: (id: string) => void) {
  await patchSettings(request, { 'ui.theme': 'codex' });
  const current = await project(request, '订单服务');
  const previous = await project(request, '旧版清算');
  const title = '退款核查';
  const goal = '核对退款接口的幂等字段';
  const answer = '旧版以原订单号和退款流水号联合去重。';
  await queueAssistantTurn(request, [
    appTool(Tool.SessionSpawn, { projectId: previous.id, title, goal }),
    { type: 'text', text: '已请旧版清算项目核查。' },
  ]);
  await queueChild(request, previous.repoPath, [{ type: 'text', text: answer }]);
  await queueAssistantTurn(request, [{ type: 'text', text: '建议新接口沿用这两个字段。' }]);
  await page.goto(`/?assistantProjectId=${current.id}`);
  await expect(page.getByRole('button', { name: '会话项目' })).toHaveAccessibleDescription('订单服务');
  await send(page, '对照旧版退款规则');
  const stream = page.getByTestId('home-messages');
  const sent = stream.getByRole('link', { name: '发给 · 旧版清算 / 退款核查' });
  await expect(sent).toBeVisible();
  const childId = new URL(await sent.evaluate((a: HTMLAnchorElement) => a.href)).searchParams.get('conversation');
  if (!childId) throw new Error('Missing peer session link');
  ownConversation(childId);
  await expect(stream).toContainText('建议新接口沿用这两个字段。');
  return { stream, sent, childId, directory: previous.repoPath, goal, answer };
}

test('跨项目只读委派，往来胶囊可在原会话之间往返，协作面板显示目标项目', async ({ page, request, ownConversation }) => {
  const { stream, sent, goal, answer } = await completedDelegation(page, request, ownConversation);
  await expect(stream.getByRole('link', { name: '来自 · 旧版清算 / 退款核查' })).toBeVisible();
  await expect(stream).toContainText(answer);
  const branch = page.getByRole('complementary', { name: '项目与会话' }).getByTestId('related-work');
  await expect(branch.getByRole('button', { name: /退款核查.*旧版清算.*子会话/ })).toHaveCount(1);
  await capture(page, 'session-contacts');
  await sent.click();
  const parent = stream.getByRole('link', { name: '来自 · 订单服务 / 对照旧版退款规则' });
  await expect(parent).toBeVisible();
  await expect(stream).toContainText(goal);
  await parent.click();
  await stream.getByRole('button', { name: '子智能体 · 1 项' }).click();
  const panel = page.getByRole('complementary', { name: '协作', exact: true });
  await expect(panel.getByRole('button', { name: new RegExp(goal) })).toContainText('旧版清算');
  const messages = panel.getByRole('region', { name: '会话往来' });
  await expect(messages.getByRole('link')).toHaveCount(2);
  await expect(messages).toContainText(answer);
  await capture(page, 'session-collaboration');
});

test('子会话等待补充时折叠保留提示，不增加审批数', async ({ page, request, ownConversation }) => {
  const current = await project(request, '核对服务');
  const owner = await request.post(`${API_BASE}/assistant/conversations`, {
    headers: AUTH,
    data: { projectId: current.id, title: '退款核对' },
  });
  await expect(owner).toBeOK();
  const { id }: { id: string } = await owner.json();
  ownConversation(id);
  await queueAssistantTurn(request, [appTool(Tool.SessionSpawn, { title: '明细检查', goal: '核对明细' })]);
  await queueChild(request, current.repoPath, [
    appTool(Tool.SessionSend, { targetSessionId: id, message: '核对哪个月份？', expectReply: true }),
  ]);
  await queueAssistantTurn(request, [{ type: 'text', text: '请补充要核对的月份。' }]);
  await page.goto(`/?conversation=${id}`);
  await send(page, '退款核对');
  const stream = page.getByTestId('home-messages');
  const peer = stream.getByRole('link', { name: /发给 · .*明细检查/ });
  const child = new URL(await peer.evaluate((e: HTMLAnchorElement) => e.href)).searchParams.get('conversation');
  if (!child) throw new Error('Missing child conversation');
  ownConversation(child);
  await expect(stream).toContainText('请补充要核对的月份。');
  const rail = page.getByRole('complementary', { name: '项目与会话' });
  const branch = rail.getByRole('button', { name: /退款核对 的 1 项工作/ });
  await branch.click();
  await expect(branch).toHaveAccessibleName('展开 退款核对 的 1 项工作 · 待处理');
});

test('委派结束后在子会话发新消息，收到回复和刷新后仍停留在子会话', async ({ page, request, ownConversation }) => {
  const { stream, sent, childId, directory } = await completedDelegation(page, request, ownConversation);
  await sent.click();
  const parent = stream.getByRole('link', { name: '来自 · 订单服务 / 对照旧版退款规则' });
  await expect(parent).toBeVisible();
  const reply = '新订单的退款已到账。';
  await queueChild(request, directory, [{ type: 'text', text: reply }]);
  await send(page, '这笔新订单的退款进度呢？');
  await expect(stream).toContainText(reply);
  await expect(page).toHaveURL((url) => url.searchParams.get('conversation') === childId);
  await page.reload();
  await expect(stream).toContainText(reply);
  await parent.click();
  await expect(stream).toContainText('建议新接口沿用这两个字段。');
  await expect(stream).not.toContainText(reply);
});

test('跨项目写入的确认卡展示目标仓库，取消不创建子会话', async ({ page, request }) => {
  const current = await project(request, '客户服务');
  const previous = await project(request, '协议库');
  await queueAssistantTurn(request, [
    appTool(Tool.SessionSpawn, { projectId: previous.id, role: 'build', goal: '完善错误码说明' }),
  ]);
  await page.goto(`/?assistantProjectId=${current.id}`);
  await expect(page.getByRole('button', { name: '会话项目' })).toHaveAccessibleDescription('客户服务');
  await send(page, '请修改协议库的文档');
  const card = page.getByTestId('confirmation-card');
  await expect(card).toContainText('协议库');
  await expect(card).toContainText(previous.repoPath);
  await expect(card).not.toContainText(current.repoPath);
  await expect(card).toContainText('独立工作区');
  await card.getByRole('button', { name: '取消', exact: true }).click();
  await expect(card).toContainText('已取消');
  await expect(page.getByTestId('home-messages').getByRole('link', { name: /发给 ·/ })).toHaveCount(0);
});
