import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AssistantToolName } from '@aw/shared';
import { type APIRequestContext, expect } from '@playwright/test';
import { diagnosticServer } from '../packages/server/test/helpers/language-server.ts';
import { test } from './assistant-fixtures.ts';
import { openBeside } from './collaboration-samples.ts';
import { API_BASE, AUTH } from './env.ts';
import { appTool, createProject, type FakeStep, openWorkspaceTab } from './helpers.ts';

async function registerChildren(request: APIRequestContext, id: string, ownConversation: (id: string) => void) {
  const response = await request.get(API_BASE + '/assistant/conversations/' + id + '/delegations', { headers: AUTH });
  await expect(response).toBeOK();
  const { items }: { items: { childId: string }[] } = await response.json();
  for (const child of items) ownConversation(child.childId);
}

test('从自然语言发起委派、补充说明并返回主会话汇总，语言诊断定位目标行列并在修复后清除', async ({
  page,
  request,
  ownConversation,
}) => {
  const project = await createProject(request, null);
  const directory = project.repoPath;
  const file = join(directory, 'source.ts');
  await writeFile(file, 'first\nsecond\n   broken\n');
  await writeFile(join(directory, 'lang.mjs'), diagnosticServer);
  await writeFile(
    join(directory, 'opencode.json'),
    JSON.stringify({
      lsp: { fixture: { command: [process.execPath, join(directory, 'lang.mjs'), 'pull'], extensions: ['.ts'] } },
    }),
  );
  expect(
    (
      await request.put(API_BASE + '/assistant/development/trust', {
        headers: AUTH,
        data: { projectId: project.id, trusted: true },
      })
    ).ok(),
  ).toBeTruthy();
  const created = await request.post(API_BASE + '/assistant/development/conversations', {
    headers: AUTH,
    data: { projectId: project.id, kind: 'direct', agentId: 'build' },
  });
  expect(created.ok()).toBeTruthy();
  const { id }: { id: string } = await created.json();
  ownConversation(id);
  async function queue(agent: string, steps: FakeStep[]) {
    const response = await request.post(API_BASE + '/dev/fake-opencode/scripts', {
      headers: AUTH,
      data: { match: { agent, directory }, steps },
    });
    expect(response.ok()).toBeTruthy();
  }
  await queue('aw-development-build', [
    appTool(AssistantToolName.SessionSpawn, { goal: '查找异常内容', expectedOutput: '提供文件和行号' }),
    { type: 'text', text: '已安排核对异常内容。' },
  ]);
  await queue('aw-development-readonly', [
    {
      type: 'tool',
      tool: 'read',
      input: { path: 'source.ts', token: 'fixture-private-value' },
      output: 'fixture-hidden-output',
    },
    { type: 'text', text: '已找到 source.ts 第 3 行。' },
  ]);
  await page.goto('/?conversation=' + id);
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  await input.fill('请分工查找异常内容，告诉我文件和行号。');
  await input.press('ControlOrMeta+Enter');
  const stream = page.getByTestId('home-messages');
  await stream.getByRole('button', { name: '子智能体 · 1 项' }).click();
  await registerChildren(request, id, ownConversation);
  const panel = page.getByRole('complementary', { name: '协作' });
  await expect(panel.getByRole('button', { name: '委派给 Agent' })).toHaveCount(0);
  const row = panel.getByRole('region').getByRole('button', { name: /查找异常内容/ });
  await expect(row).toContainText('已完成');
  await openBeside(panel.getByTestId('work-row').filter({ hasText: '查找异常内容' }));
  const detail = page.getByRole('complementary', { name: '子智能体' });
  await expect(detail).toContainText('只读分析');
  await detail.getByText('执行过程与工具记录', { exact: true }).click();
  await expect(detail).toContainText('提供文件和行号');
  await expect(detail).toContainText('读取文件');
  await expect(detail).not.toContainText('fixture-private-value');
  await expect(detail).not.toContainText('fixture-hidden-output');
  await expect(detail).toContainText('已找到 source.ts 第 3 行。');
  await queue('aw-development-build', [{ type: 'text', text: '已记录补充说明。' }]);
  await detail.getByRole('textbox', { name: '补充说明' }).fill('下一步只核对本地文件');
  const note = page.waitForRequest(
    (request) => request.method() === 'POST' && request.url().endsWith('/assistant/conversations/' + id + '/messages'),
  );
  await detail.getByRole('button', { name: '发给主助手' }).click();
  const { delegationId, text }: { delegationId: string; text: string } = (await note).postDataJSON();
  expect(delegationId).toBeTruthy();
  expect(text).not.toContain(delegationId);
  await expect(stream).toContainText('已记录补充说明。');
  await expect(stream.getByTestId('assistant-user-message').last()).toContainText('查找异常内容');
  await detail.getByRole('link', { name: '查看子对话与工具记录' }).click();
  await expect(stream).toContainText('已找到 source.ts 第 3 行。');
  await expect(stream).toContainText('读取文件');
  await expect(stream).not.toContainText(/fixture-private-value|fixture-hidden-output/);
  await page.getByRole('link', { name: '返回主会话' }).click();
  await expect(row).toHaveCount(1);
  // 子聊天也在主页。侧栏里点主会话的委派汇总时，协作面板应回到发起方。
  await stream.getByRole('button', { name: '查找异常内容', exact: true }).click();
  await expect(stream).toContainText('已找到 source.ts 第 3 行。');
  const childId = new URL(page.url()).searchParams.get('conversation');
  await page.getByRole('button', { name: '问主助手' }).click();
  const parent = page.getByRole('complementary', { name: '应用助手' });
  await queue('aw-development-build', [{ type: 'text', text: '收到了第 3 行的核查结果。' }]);
  const sent = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/' + id + '/messages'));
  await parent.getByLabel('发给助手的消息').fill('看一下这里的结果');
  await parent.getByLabel('发给助手的消息').press('Enter');
  expect((await sent).postDataJSON().workRefs).toEqual([{ kind: 'delegation', id: delegationId }]);
  await expect(parent).toContainText('收到了第 3 行的核查结果。');
  await expect(stream).not.toContainText('收到了第 3 行的核查结果。');
  await parent.getByRole('button', { name: '子智能体 · 1 项' }).click();
  await expect(page).toHaveURL(new RegExp('conversation=' + id));
  await expect(row).toBeVisible();
  await queue('aw-development-build', [
    { type: 'text', text: `汇总完成，见第 3 行。[核查原件](/conversation/${childId})` },
  ]);
  await button('更多协作操作').click();
  await button('汇总结果').click();
  await expect(stream).toContainText('汇总完成，见第 3 行。');
  const source = stream.getByRole('link', { name: '核查原件' });
  await expect(source).toHaveAttribute('href', `/?conversation=${childId}&original=true`);
  await source.click();
  await expect(stream).toContainText('已找到 source.ts 第 3 行。');
  expect(new URL(page.url()).searchParams.get('conversation')).toBe(childId);
  await page.goBack();
  await expect(stream).toContainText('汇总完成，见第 3 行。');
  await openWorkspaceTab(page, '工具');
  const paths = page.getByLabel('工作区相对路径，每行一个');
  await paths.fill('source.ts');
  await button('检查诊断').click();
  await expect(page.getByText('fixture: expected a value')).toBeVisible();
  await page.getByLabel('按严重程度筛选').selectOption('warning');
  await expect(page.getByText('当前筛选没有匹配项。')).toBeVisible();
  await page.getByLabel('按严重程度筛选').selectOption('error');
  await button('错误 · 第 3 行，第 4 列').click();
  const preview = page.getByLabel('文件预览', { exact: true });
  await expect(preview).toHaveValue(/broken/);
  await expect(preview).toHaveJSProperty('selectionStart', 'first\nsecond\n   '.length);
  await writeFile(file, 'first\nsecond\n   fixed\n');
  await openWorkspaceTab(page, '工具');
  await button('检查诊断').click();
  await expect(page.getByText('服务已报告无诊断')).toBeVisible();
  await expect(page.getByText('fixture: expected a value')).toHaveCount(0);
});

test('同轮两项委派可分别停止和全部停止，已结束的工作留在原轮次', async ({ request, page, ownConversation }) => {
  const project = await createProject(request, null);
  const created = await request.post(API_BASE + '/assistant/development/conversations', {
    headers: AUTH,
    data: { projectId: project.id, kind: 'direct', agentId: 'build' },
  });
  await expect(created).toBeOK();
  const { id }: { id: string } = await created.json();
  ownConversation(id);
  const directory = project.repoPath;
  const queue = (agent: string, steps: FakeStep[]) =>
    request.post(API_BASE + '/dev/fake-opencode/scripts', {
      headers: AUTH,
      data: { match: { agent, directory }, steps },
    });
  await expect(
    await queue('aw-development-build', [
      appTool(AssistantToolName.SessionSpawn, { goal: '核对收款入口', expectedOutput: '给出入口位置' }),
      appTool(AssistantToolName.SessionSpawn, { goal: '检查退款列表', expectedOutput: '给出列表条件' }),
      { type: 'text', text: '已安排两项工作' },
    ]),
  ).toBeOK();
  for (const _ of [1, 2]) await expect(await queue('aw-development-readonly', [{ type: 'hang' }])).toBeOK();
  await page.goto('/?conversation=' + id);
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  await input.fill('请分工核对收款入口和退款列表');
  await input.press('ControlOrMeta+Enter');
  const turn = page.getByTestId('home-messages').getByRole('button', { name: '子智能体 · 2 项', exact: true });
  await turn.click();
  await registerChildren(request, id, ownConversation);
  const panel = page.getByRole('complementary', { name: '协作' });
  const active = panel.getByRole('region', { name: '进行中' });
  const stopped = panel.getByRole('region', { name: '已结束' });
  await expect(active.getByTestId('work-title')).toHaveCount(2);
  await expect(page.getByTestId('home-messages')).toContainText('已安排两项工作');
  await expect(page.getByTestId('home-messages').getByTestId('assistant-action')).toHaveCount(0);
  await expect(page.getByTestId('home-messages')).not.toContainText('委派给子智能体');
  await openBeside(active.getByTestId('work-row').filter({ hasText: '核对收款入口' }));
  const detail = page.getByRole('complementary', { name: '子智能体' });
  await detail.getByRole('button', { name: '停止', exact: true }).click();
  await expect(detail).toContainText('已停止');
  await page.getByRole('tab', { name: '协作', exact: true }).click();
  await expect(active.getByTestId('work-title')).toHaveCount(1);
  await expect(stopped).toContainText('核对收款入口');
  await panel.getByRole('button', { name: '停止全部委派' }).click();
  await expect(stopped.getByTestId('work-title')).toHaveCount(2);
  await expect(turn).toHaveCount(1);
  await expect(
    page.getByRole('region', { name: '对话工具' }).getByRole('button', { name: '协作 2', exact: true }),
  ).toBeVisible();
});

test('写入委派按原范围确认，展示工作、资料与隔离目录，取消不派发', async ({ request, page, ownConversation }) => {
  const project = await createProject(request, null);
  const created = await request.post(API_BASE + '/assistant/development/conversations', {
    headers: AUTH,
    data: { projectId: project.id, kind: 'direct', agentId: 'build' },
  });
  await expect(created).toBeOK();
  const { id }: { id: string } = await created.json();
  ownConversation(id);
  await expect(
    await request.post(API_BASE + '/dev/fake-opencode/scripts', {
      headers: AUTH,
      data: {
        match: { agent: 'aw-development-build', directory: project.repoPath },
        steps: [
          appTool(AssistantToolName.SessionSpawn, {
            goal: '补充开发说明',
            expectedOutput: '展示说明变更',
            isolated: true,
            role: 'build',
            material: '本地核验命令',
          }),
          { type: 'text', text: '需要先批准本次写入' },
        ],
      },
    }),
  ).toBeOK();
  await page.goto('/?conversation=' + id);
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  await input.fill('请让子智能体补充开发说明');
  await input.press('ControlOrMeta+Enter');
  const approval = page.getByTestId('confirmation-card');
  await expect(approval).toContainText('补充开发说明');
  await expect(approval).toContainText('本地核验命令');
  await expect(approval).toContainText(project.name);
  await expect(approval).toContainText('在独立工作区写入');
  await expect(approval).not.toContainText(/parentId|requestId|allowWrite|agentId|[0-9a-f]{64}/);
  await approval.getByRole('button', { name: '取消', exact: true }).click();
  await expect(approval).toContainText('已取消');
  await expect(approval).not.toContainText('需要你确认');
  await expect(approval).toHaveAccessibleName(/^已取消：/);
  await page.getByRole('region', { name: '对话工具' }).getByRole('button', { name: '协作', exact: true }).click();
  await expect(page.getByRole('complementary', { name: '协作' })).toContainText('此对话还没有发起工作');
  const response = await request.get(API_BASE + '/assistant/conversations/' + id + '/delegations', { headers: AUTH });
  await expect(response).toBeOK();
  expect((await response.json()).items).toHaveLength(0);
});

test('直属委派已结束仍能整组停止，删除父会话后原文与来源说明可查', async ({ request, page, ownConversation }) => {
  const project = await createProject(request, null);
  const created = await request.post(API_BASE + '/assistant/development/conversations', {
    headers: AUTH,
    data: { projectId: project.id, kind: 'direct', agentId: 'build' },
  });
  await expect(created).toBeOK();
  const { id }: { id: string } = await created.json();
  ownConversation(id);
  const delegate = async (parentId: string, goal: string, step: FakeStep) => {
    await expect(
      await request.post(API_BASE + '/dev/fake-opencode/scripts', {
        headers: AUTH,
        data: { match: { agent: 'aw-development-readonly', directory: project.repoPath }, steps: [step] },
      }),
    ).toBeOK();
    const response = await request.post(API_BASE + '/assistant/conversations/' + parentId + '/delegations', {
      headers: AUTH,
      data: {
        requestId: randomUUID(),
        goal,
        expected: '整理报告',
        agentId: 'readonly',
        isolated: false,
        allowWrite: false,
      },
    });
    await expect(response).toBeOK();
    const { childId }: { childId: string } = await response.json();
    ownConversation(childId);
    return childId;
  };
  await page.setViewportSize({ width: 1500, height: 900 });
  const child = await delegate(id, '核对下游通知', { type: 'text', text: '发现三处回调。' });
  await page.goto('/?conversation=' + id);
  await page.getByRole('region', { name: '对话工具' }).getByRole('button', { name: '协作 1', exact: true }).click();
  const panel = page.getByRole('complementary', { name: '协作' });
  await expect(panel.getByRole('button', { name: /核对下游通知/ })).toContainText('已完成');
  const stop = panel.getByRole('button', { name: '停止全部委派' });
  await expect(stop).toHaveCount(0);
  const rail = page.getByRole('complementary', { name: '项目与会话' });
  const branch = rail.getByRole('button', { name: /的 1 项工作/ }).first();
  await branch.click();
  await expect(branch).toHaveAttribute('aria-expanded', 'false');
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  await input.fill('核对本次结果');
  await delegate(child, '检查第二处回调', { type: 'hang' });
  await expect(branch).toContainText('进行中');
  await expect(branch).toHaveAttribute('aria-expanded', 'false');
  await expect(input).toBeFocused();
  await expect(rail.getByTestId('related-work')).toHaveCount(0);
  await branch.click();
  const sub = rail.getByRole('button', { name: /展开 核对下游通知 的 1 项工作/ });
  await sub.click();
  await expect(rail.getByTestId('related-work')).toHaveCount(2);
  await expect(rail.getByRole('button', { name: /检查第二处回调.*子会话/ })).toHaveCount(1);
  await stop.click();
  await expect(stop).toHaveCount(0);
  await expect(await request.delete(API_BASE + '/assistant/conversations/' + id, { headers: AUTH })).toBeOK();
  await page.goto('/?conversation=' + child);
  await expect(page.getByText('委派记录 · 主会话已删除')).toBeVisible();
  await expect(page.getByTestId('home-messages')).toContainText('发现三处回调。');
  await expect(page.getByRole('navigation', { name: 'Agent Workflow' })).not.toContainText('核对下游通知');
});
