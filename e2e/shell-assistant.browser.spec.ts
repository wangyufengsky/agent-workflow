import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assistantConversationSchema,
  listCollaborationsOp,
  listWorkflowsOp,
  transferTargetOp,
  transferTaskOp,
} from '@aw/shared';
import { type APIRequestContext, expect, test } from '@playwright/test';
import { API_BASE, AUTH } from './env.ts';
import {
  addFromMenu,
  createProject,
  createRepo,
  deferredAppTool,
  newConversation,
  patchSettings,
  queueAssistantTurn,
  queueTurn,
} from './helpers.ts';

let hangingProjectId: string | undefined;
test.afterEach(async ({ request }) => {
  if (hangingProjectId === undefined) return;
  const projectId = hangingProjectId;
  hangingProjectId = undefined;
  // 本文件故意挂起执行以观察忙碌状态；结束后释放共享后端的调度槽位。
  const tasks = await (await request.get(`${API_BASE}/tasks?projectId=${projectId}`, { headers: AUTH })).json();
  for (const task of tasks.items) {
    const response = await request.post(`${API_BASE}/tasks/${task.id}/cancel`, { headers: AUTH, data: {} });
    expect(response.ok()).toBe(true);
  }
});

// J11 and the panel smoke (A-06–A-08): the assistant's turns are played by FakeOpencode through the assistant MCP.
// The file name sorts after onboarding.browser.spec.ts, which needs the shared backend without any project.

test.beforeEach(({ request }) => patchSettings(request, { 'ui.theme': 'codex', 'assistant.alwaysAllow': [] }));

async function bugfixWorkflow(request: APIRequestContext) {
  const response = await request.get(`${API_BASE}/workflows`, { headers: AUTH });
  const bugfix = listWorkflowsOp.output.parse(await response.json()).items.find((w) => w.key === 'bugfix');
  if (!bugfix) throw new Error('no bugfix workflow');
  return bugfix;
}

async function renameConversation(request: APIRequestContext, id: string, title: string) {
  await expect(
    await request.patch(`${API_BASE}/assistant/conversations/${id}`, { headers: AUTH, data: { title } }),
  ).toBeOK();
}

test('J11 对助手说开始任务 → 确认卡片 → 任务运行', async ({ page, request }) => {
  const project = await createProject(request, null);
  hangingProjectId = project.id;
  const bugfix = await bugfixWorkflow(request);
  await queueAssistantTurn(request, [
    deferredAppTool('tasks_create', {
      projectId: project.id,
      workflowId: bugfix.id,
      requirement: '助手开的任务：退款金额少算了运费',
    }),
    { type: 'text', text: '我准备开始一个修 Bug 任务，请在卡片上确认。' },
  ]);
  await queueAssistantTurn(request, [{ type: 'text', text: '任务已经开始了。' }]);
  // The task's first step keeps working, so the task stays running.
  await queueTurn(request, project, { title: '定位根因' }, [{ type: 'hang' }]);

  // Away from home: there ⌘J goes to the page's own input (D112).
  await page.goto('/settings');
  // The shell's shortcuts listen once the page has rendered.
  await expect(page.getByRole('main').getByRole('heading', { name: '设置', exact: true })).toBeVisible();
  // The panel floats over the page instead of taking a column from it (D84).
  const pageWidth = (await page.locator('main').boundingBox())?.width;
  await page.keyboard.press('ControlOrMeta+j');
  const panel = page.getByRole('complementary', { name: '应用助手' });
  await expect(panel).toBeVisible();
  expect((await page.locator('main').boundingBox())?.width).toBe(pageWidth);
  // 唯一用户消息属于本例新建聊天，不依赖共享后端没有其他历史。
  await newConversation(panel);
  await panel.getByRole('button', { name: '会话项目' }).click();
  await panel.getByRole('menuitemradio', { name: project.name, exact: true }).click();
  await expect(panel.getByRole('button', { name: '会话项目' })).toHaveAccessibleDescription(project.name);
  await expect(panel.getByTestId('assistant-user-message')).toHaveCount(0);
  await panel.getByLabel('发给助手的消息').fill('帮我修一下：助手开的任务：退款金额少算了运费');
  const created = page
    .waitForResponse((r) => r.url() === `${API_BASE}/assistant/conversations` && r.request().method() === 'POST')
    .then(async (r) => assistantConversationSchema.parse(await r.json()));
  const first = page.waitForResponse(
    async (r) =>
      r.url().includes('/assistant/collaborations?id=') &&
      r.url() === `${API_BASE}/assistant/collaborations?id=${(await created).id}`,
  );
  await panel.getByLabel('发给助手的消息').press('ControlOrMeta+Enter');
  await expect(panel.getByTestId('assistant-user-message')).toHaveText('帮我修一下：助手开的任务：退款金额少算了运费');

  const card = panel.getByTestId('confirmation-card');
  await expect(card).toContainText('开始任务');
  await expect(card).toContainText('助手开的任务：退款金额少算了运费');
  await expect(card).toContainText('等待确认');
  // Parameters read in words: ids as the objects' names, fields by their labels (15 §4).
  await expect(card).toContainText(`项目${project.name}`);
  await expect(card).toContainText('流程修 Bug');
  await expect(card).not.toContainText(project.id);
  await expect(card).not.toContainText('workflowId');
  // 首读已缓存空摘要。先触发一次空摘要刷新，等任务创建后再放回，让新摘要最后到达。
  const summary = await first;
  expect(listCollaborationsOp.output.parse(await summary.json()).items).toEqual([]);
  const empty = Promise.withResolvers<void>();
  const task = Promise.withResolvers<void>();
  const releaseEmpty = Promise.withResolvers<void>();
  const releaseTask = Promise.withResolvers<void>();
  await page.route(summary.url(), async (route) => {
    const response = await route.fetch();
    const { items } = listCollaborationsOp.output.parse(await response.json());
    (items.length ? task : empty).resolve();
    await (items.length ? releaseTask : releaseEmpty).promise;
    await route.fulfill({ response });
  });
  try {
    await renameConversation(request, (await created).id, '退款金额');
    await empty.promise;
    await card.getByRole('button', { name: '确认', exact: true }).click();
    await expect(card).toContainText('已执行');
    await expect(panel).toContainText('任务已经开始了。');
    await task.promise;
    const late = page.waitForResponse(summary.url());
    releaseEmpty.resolve();
    await (await late).finished();
    await expect(
      panel.locator('[aria-busy="true"]').filter({ hasText: '助手开的任务：退款金额少算了运费' }),
    ).toBeVisible();
    await expect(panel.getByTestId('entity-card').getByRole('button', { name: '打开' })).toHaveCount(0);
  } finally {
    releaseEmpty.resolve();
    releaseTask.resolve();
  }

  // The produced task shows as a navigation card whose status follows the task (D66).
  const taskCard = panel.getByTestId('entity-card');
  await expect(taskCard).toContainText('助手开的任务：退款金额少算了运费');
  await expect(taskCard).toContainText('执行中');
  await taskCard.getByRole('button', { name: '打开' }).click();
  const detail = page.getByRole('complementary', { name: '任务详情', exact: true });
  await expect(detail).toContainText('助手开的任务：退款金额少算了运费');
  await detail.getByRole('link', { name: '打开完整任务' }).click();
  await expect(page).toHaveURL(/\/tasks\/[0-9a-f-]+$/);
  await expect(page.getByRole('heading', { name: '助手开的任务：退款金额少算了运费' })).toBeVisible();
  await expect(panel).toBeVisible();
});

test('刷新协作摘要时已关联的任务卡和无来源旧卡都保持可用', async ({ page, request }) => {
  const { id: projectId } = await createProject(request, null);
  const { id: workflowId } = await bugfixWorkflow(request);
  const chat = await request.post(`${API_BASE}/assistant/conversations`, { headers: AUTH, data: { projectId } });
  const { id } = assistantConversationSchema.parse(await chat.json());
  const transfer = `${API_BASE}/assistant/task-transfers`;
  const preview = await request.get(`${transfer}/target`, { headers: AUTH, params: { id, projectId, workflowId } });
  const { revision } = transferTargetOp.output.parse(await preview.json());
  const draft = async (requirement: string) => {
    const response = await request.post(transfer, {
      headers: AUTH,
      data: {
        source: { id, requestId: requirement, revision, skills: [], workspaceFiles: [] },
        task: { projectId, workflowId, requirement, start: false },
      },
    });
    return transferTaskOp.output.parse(await response.json());
  };
  const linked = await draft('已关联的任务');
  const legacy = await draft('旧版留下的任务');
  // 只模拟旧任务没有来源关系，消息、任务详情和另一张卡的摘要均取自真实后端。
  const received = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let refreshing = false;
  await page.route(`${API_BASE}/assistant/collaborations?id=${id}`, async (route) => {
    const response = await route.fetch();
    const { items } = listCollaborationsOp.output.parse(await response.json());
    if (refreshing) {
      received.resolve();
      await release.promise;
    }
    await route.fulfill({ json: { items: items.filter((item) => item.id !== legacy.id) } });
  });
  await page.goto(`/?conversation=${id}`);
  const cards = page.getByTestId('home-messages').getByTestId('entity-card');
  const open = (title: string) => cards.filter({ hasText: title }).getByRole('button', { name: '打开' });
  await expect(open(legacy.title)).toBeVisible();
  await expect(open(linked.title)).toBeVisible();
  refreshing = true;
  try {
    await renameConversation(request, id, '查看历史任务');
    await received.promise;
    await expect(open(linked.title)).toBeEnabled();
    await open(legacy.title).click();
    await expect(page).toHaveURL(new RegExp(`/tasks/${legacy.id}$`));
  } finally {
    release.resolve();
  }
});

test('助手只预填需求也进入可提交的任务表单', async ({ page, request }) => {
  const project = await createProject(request, null);
  await queueAssistantTurn(request, [
    deferredAppTool('open_form', {
      form: 'tasks.create',
      values: { projectId: project.id, requirement: '补上分页入口' },
    }),
    { type: 'text', text: '请核对需求。' },
  ]);
  await page.goto(`/?projectId=${project.id}`);
  const input = page.getByRole('textbox', { name: '告诉助手，或开始任务' });
  await input.fill('准备任务');
  await input.press('ControlOrMeta+Enter');
  await expect(page.getByRole('textbox', { name: '需求' })).toHaveValue('补上分页入口');
  await expect(page.getByRole('button', { name: /^开始 / })).toBeEnabled();
});

test('助手预填浏览器测试地址和写入范围，由用户确认', async ({ page, request }) => {
  const project = await createProject(request, null);
  const workflows: { items: { id: string; key: string }[] } = await (
    await request.get(`${API_BASE}/workflows`, { headers: AUTH })
  ).json();
  const workflow = workflows.items.find((item) => item.key === 'browser_test');
  if (workflow === undefined) throw new Error('no browser test workflow');
  const target = 'http://127.0.0.1:5173/cards';
  await queueAssistantTurn(request, [
    deferredAppTool('open_form', {
      form: 'tasks.create',
      values: {
        projectId: project.id,
        workflowId: workflow.id,
        requirement: '复测卡牌筛选',
        browserTest: { target, writes: [{ method: 'POST', path: '/api/test-filter' }] },
      },
    }),
    { type: 'text', text: '请核对测试范围。' },
  ]);

  await page.goto(`/?projectId=${project.id}`);
  const input = page.getByRole('textbox', { name: '告诉助手，或开始任务' });
  await input.fill('帮我准备复测');
  await input.press('ControlOrMeta+Enter');
  const address = page.getByRole('textbox', { name: '测试地址' });
  const writes = page.getByRole('textbox', { name: /允许写入的接口/ });
  const approval = page.getByRole('checkbox', { name: /我确认这是测试环境/ });
  const start = page.getByRole('button', { name: /^开始 / });
  await expect(address).toHaveValue(target);
  await expect(writes).toHaveValue('POST /api/test-filter');
  await expect(approval).not.toBeChecked();
  await expect(start).toBeDisabled();
  await approval.check();
  await expect(start).toBeEnabled();
  await address.fill('http://127.0.0.1:5173/other');
  await expect(approval).not.toBeChecked();
  await expect(start).toBeDisabled();
});

test('主页的建议在主页上提问；open_page 带用户离开时面板接着显示对话；卡片上「总是允许」后可在设置中撤销', async ({
  page,
  request,
}) => {
  const project = await createProject(request, null);
  await queueAssistantTurn(request, [
    deferredAppTool('open_page', { page: 'inbox' }),
    { type: 'text', text: '已为你打开。' },
  ]);
  await queueAssistantTurn(request, [
    deferredAppTool('projects_update', { id: project.id, checkCommand: 'npm test' }),
    { type: 'text', text: '请确认。' },
  ]);
  await queueAssistantTurn(request, [{ type: 'text', text: '改好了。' }]);

  await page.goto(`/?projectId=${project.id}`);
  await addFromMenu(page, '试试问');
  await page.getByRole('group', { name: '试试问' }).getByRole('button', { name: '哪些事需要我处理' }).click();
  // The assistant took the user to another page: the panel shows the same conversation there (D112).
  await expect(page).toHaveURL(/\/inbox$/);
  const panel = page.getByRole('complementary', { name: '应用助手' });
  await expect(panel.getByTestId('assistant-user-message')).toHaveText('哪些事需要我处理');
  await expect(panel).toContainText('已为你打开。');
  // The call reads as what it does; its internal name stays in the expandable details (15 §6).
  await expect(panel.getByTestId('assistant-action').locator('summary')).toHaveText('打开页面');

  await panel.getByLabel('发给助手的消息').fill('把检查命令设成 npm test');
  await panel.getByRole('button', { name: '发送' }).click();
  const card = panel.getByTestId('confirmation-card');
  await card.getByRole('button', { name: '确认并总是允许' }).click();
  await expect(card).toContainText('已执行');
  await expect(panel).toContainText('改好了。');

  await page.getByRole('link', { name: '设置', exact: true }).click();
  await page
    .locator('summary')
    .filter({ hasText: /^助手$/ })
    .click();
  const allowed = page.getByRole('list', { name: '总是允许的操作' });
  await expect(allowed).toContainText('修改项目');
  // The panel floats over the page's right side (D84): what it covers is reached once it is closed.
  await page.keyboard.press('ControlOrMeta+j');
  await expect(panel).toBeHidden();
  await allowed.getByRole('button', { name: '撤销' }).click();
  await expect(page.getByText('还没有总是允许的操作')).toBeVisible();
});

test('没有 Git 的目录：确认卡片列出初始化要做的事与将纳入的文件，确认后项目已添加（D153）', async ({
  page,
  request,
}) => {
  // Any project, so that the shell shows instead of the onboarding page.
  await createProject(request, null);
  const dir = await mkdtemp(join(tmpdir(), 'aw-e2e-plain-'));
  await writeFile(join(dir, 'package.json'), '{}');
  await queueAssistantTurn(request, [
    deferredAppTool('projects_initGit', { repoPath: dir, name: '静态站' }),
    { type: 'text', text: '这个目录还没有 Git，请在卡片上确认初始化。' },
  ]);
  await queueAssistantTurn(request, [{ type: 'text', text: '已初始化并添加。' }]);

  // What the first commit takes is held back: until it shows, the card cannot be confirmed (D153).
  let releasePreview = () => {};
  const previewHeld = new Promise<void>((resolve) => {
    releasePreview = resolve;
  });
  await page.route('**/projects/git-init/preview', async (route) => {
    await previewHeld;
    await route.continue();
  });

  await page.goto('/settings');
  await expect(page.getByRole('main').getByRole('heading', { name: '设置', exact: true })).toBeVisible();
  await page.keyboard.press('ControlOrMeta+j');
  const panel = page.getByRole('complementary', { name: '应用助手' });
  // The draft stays visible while its first send waits for creation; another send must not fall through to another chat.
  let releaseCreate = () => {};
  const createHeld = new Promise<void>((resolve) => {
    releaseCreate = resolve;
  });
  await page.route('**/assistant/conversations', async (route) => {
    if (route.request().method() === 'POST') await createHeld;
    await route.continue();
  });
  await newConversation(panel);
  await expect(panel.getByTestId('assistant-user-message')).toHaveCount(0);
  const input = panel.getByLabel('发给助手的消息');
  await input.fill(`把 ${dir} 加成项目`);
  await input.press('ControlOrMeta+Enter');
  await expect(panel.getByRole('button', { name: '发送', exact: true })).toBeDisabled();
  await expect(input).toHaveValue(`把 ${dir} 加成项目`);
  releaseCreate();

  const card = panel.getByTestId('confirmation-card');
  await expect(card).toContainText('初始化 Git 并添加项目');
  await expect(card.getByRole('button', { name: '确认', exact: true })).toBeDisabled();
  await expect(card.getByRole('button', { name: '确认并总是允许' })).toBeDisabled();
  releasePreview();
  await expect(card).toContainText('写入 .gitignore，忽略 node_modules/');
  await expect(card).toContainText('把现有的 2 个文件');
  await card.getByRole('button', { name: '确认', exact: true }).click();
  await expect(card).toContainText('已执行');
  await expect(panel.getByTestId('entity-card')).toContainText('静态站');
});

test('总是允许的调用直接执行并出现对象卡片；对象删除后卡片显示「已删除」', async ({ page, request }) => {
  await createProject(request, null);
  await patchSettings(request, { 'assistant.alwaysAllow': ['projects.create'] });
  const repoPath = createRepo();
  await queueAssistantTurn(request, [
    // A native tool may print anything, malformed JSON included: only the app's tools are read as JSON.
    { type: 'tool', tool: 'bash', input: { command: 'git status' }, output: '{ unfinished' },
    deferredAppTool('projects_create', { repoPath, name: '助手加的项目' }),
    { type: 'text', text: '项目已添加。' },
  ]);

  await page.goto('/settings');
  await expect(page.getByRole('main').getByRole('heading', { name: '设置', exact: true })).toBeVisible();
  await page.keyboard.press('ControlOrMeta+j');
  const panel = page.getByRole('complementary', { name: '应用助手' });
  // Its own conversation: the cards of an earlier test's stay out of it.
  await newConversation(panel);
  await panel.getByLabel('发给助手的消息').fill('把这个仓库加成项目');
  await panel.getByLabel('发给助手的消息').press('ControlOrMeta+Enter');
  const card = panel.getByTestId('entity-card');
  await expect(card).toContainText('助手加的项目');
  await expect(card.getByRole('button', { name: '打开' })).toBeEnabled();
  await expect(panel.getByTestId('assistant-action').filter({ hasText: '添加项目' })).toBeVisible();
  await expect(panel.getByTestId('assistant-action').filter({ hasText: '运行命令' })).toContainText('git status');
  const toolName = panel.getByText(/projects_create/);
  await expect(toolName).toBeHidden();
  await panel.getByTestId('assistant-action').filter({ hasText: '添加项目' }).locator('summary').click();
  await expect(toolName).toBeVisible();

  const projects: { items: { id: string; name: string }[] } = await (
    await request.get(`${API_BASE}/projects`, { headers: AUTH })
  ).json();
  const added = projects.items.find((p) => p.name === '助手加的项目');
  if (added === undefined) throw new Error('project not added');
  await request.delete(`${API_BASE}/projects/${added.id}`, { headers: AUTH });

  // With reduced motion the panel only fades; it still opens and closes (D84).
  await page.emulateMedia({ reducedMotion: 'reduce' });
  // 在历史会话仍在读取时打开面板，覆盖输入框先禁用、再随会话挂载的顺序。
  const { promise: conversationsHeld, resolve: releaseConversations } = Promise.withResolvers<void>();
  await page.route('**/assistant/conversations', async (route) => {
    await conversationsHeld;
    await route.continue();
  });
  try {
    await page.reload();
    await expect(page.getByRole('main').getByRole('heading', { name: '设置', exact: true })).toBeVisible();
    await page.keyboard.press('ControlOrMeta+j');
    await expect(panel.getByLabel('发给助手的消息')).toBeDisabled();
  } finally {
    releaseConversations();
  }
  await expect(card).toContainText('已删除');
  await expect(card.getByRole('button', { name: '打开' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
});

test('J25 主页：让助手开始任务 → 主页上的确认卡片 → 导航卡片与任务列表 → 打开任务页，面板接着显示同一对话', async ({
  page,
  request,
}) => {
  const project = await createProject(request, null);
  const bugfix = await bugfixWorkflow(request);
  const requirement = '主页开的任务：登录页记不住密码';
  hangingProjectId = project.id;
  await queueAssistantTurn(request, [
    deferredAppTool('tasks_create', { projectId: project.id, workflowId: bugfix.id, requirement }),
    { type: 'text', text: '用修 Bug 流程来做，请在卡片上确认。' },
  ]);
  await queueAssistantTurn(request, [{ type: 'text', text: '任务已经开始了。' }]);
  await queueTurn(request, project, { title: '定位根因' }, [{ type: 'hang' }]);

  await page.goto(`/?projectId=${project.id}`);
  await expect(page.getByLabel('告诉助手，或开始任务')).toBeVisible();
  // On the home page ⌘J goes to the page's own input, which asks the assistant by default (D111, D112).
  await page.keyboard.press('ControlOrMeta+j');
  const input = page.getByRole('textbox', { name: '告诉助手，或开始任务' });
  await expect(input).toBeFocused();
  await input.fill(`帮我修一下：${requirement}`);
  await input.press('ControlOrMeta+Enter');

  // The conversation is the page now; the panel stays closed here.
  await expect(page).toHaveURL(/[?&]conversation=/);
  const stream = page.getByTestId('home-messages');
  await expect(stream.getByTestId('assistant-user-message')).toHaveText(`帮我修一下：${requirement}`);
  await expect(page.getByRole('complementary', { name: '应用助手' })).toHaveCount(0);
  const card = stream.getByTestId('confirmation-card');
  await expect(card).toContainText('开始任务');
  await card.getByRole('button', { name: '确认', exact: true }).click();
  await expect(card).toContainText('已执行');
  await expect(stream).toContainText('任务已经开始了。');
  const taskCard = stream.getByTestId('entity-card');
  await expect(taskCard).toContainText(requirement);
  // The rail beside the conversation lists the task the assistant started.
  await page
    .getByRole('navigation', { name: 'Agent Workflow' })
    .getByRole('button', { name: /^任务(?:\s*\d+)?$/ })
    .click();
  await expect(page.getByRole('complementary', { name: '任务', exact: true })).toContainText(requirement);
  await page.keyboard.press('Escape');

  await taskCard.getByRole('button', { name: '打开' }).click();
  const detail = page.getByRole('complementary', { name: '任务详情', exact: true });
  await expect(detail).toContainText(requirement);
  await detail.getByRole('link', { name: '打开完整任务' }).click();
  await expect(page).toHaveURL(/\/tasks\/[0-9a-f-]+$/);
  await expect(page.getByRole('heading', { name: requirement })).toBeVisible();
  const panel = page.getByRole('complementary', { name: '应用助手' });
  await expect(panel.getByTestId('assistant-user-message')).toHaveText(`帮我修一下：${requirement}`);

  // Back home with the panel open: the conversation moves onto the page and the panel closes.
  await page.getByRole('link', { name: '主页', exact: true }).click();
  await expect(page).toHaveURL(/[?&]conversation=/);
  await expect(page.getByTestId('home-messages')).toContainText('任务已经开始了。');
  await expect(panel).toHaveCount(0);
});
