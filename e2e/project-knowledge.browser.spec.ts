import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import {
  getKnowledgeOp,
  MCP_TOOL_PREFIX,
  McpToolName,
  OPENCODE_AGENT_NAME,
  readProjectDesignSectionOp,
  ThemeId,
  TranscriptEntryKind,
  transcriptPageSchema,
} from '@aw/shared';
import { expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import {
  createProject,
  deferredAppTool,
  type FakeStep,
  git,
  newConversation,
  patchSettings,
  queueAssistantTurn,
  queueResearchTurn,
  queueTurn,
  TASK_RUN_TIMEOUT_MS,
} from './helpers.ts';
import { readyModuleDesign } from './ready-design-fixture.ts';

// J12 (K-09): a question about a project, its research, an answer with citations, the cited source, a follow-up and
// the history. The researcher's turns are played by FakeOpencode in the project repository. The file name sorts after
// onboarding.browser.spec.ts, which needs the shared backend without any project.

const REFUND = [
  'export function refund(amount: number, fee: number) {',
  '  const net = amount - fee;',
  '  return Math.round(net * 100) / 100;',
  '}',
  '',
].join('\n');

const answer = (text: string, citations: Array<Record<string, unknown>>): FakeStep => ({
  type: 'callTool',
  name: 'submit_answer',
  args: { answer: text, citations },
});
const file = (path: string, start: number, end: number) => ({
  type: 'file',
  path,
  start_line: start,
  end_line: end,
});

test.beforeEach(({ request }) => patchSettings(request, { 'ui.theme': 'codex' }));

test('J12 提问 → 研究过程 → 带引用的回答 → 点击引用看原文 → 续问 → 对话记录', async ({ page, request }, info) => {
  const project = await createProject(request, null);
  mkdirSync(join(project.repoPath, 'src'));
  writeFileSync(join(project.repoPath, 'src/refund.ts'), REFUND);
  writeFileSync(join(project.repoPath, 'README.md'), '# Shop\n\nRefunds are rounded to cents.\n');
  git(project.repoPath, 'add', 'src/refund.ts', 'README.md');
  git(project.repoPath, 'commit', '-m', 'Add refund rules and implementation');
  const design = await readyModuleDesign(request, project, {
    path: 'src/refund.ts',
    title: '退款清算模块',
    summary: '退款金额先扣除手续费，再按分取整。',
  });
  const savedDesign = await design.read();
  const designRuns = savedDesign.runs.map(({ id }) => id);
  await queueResearchTurn(request, project, [
    { type: 'tool', tool: 'grep', input: { pattern: 'Math.round' } },
    { type: 'tool', tool: 'read', input: { filePath: join(project.repoPath, 'src/refund.ts') } },
    answer('退款清算模块的 `refund()` 将净额四舍五入到分 [1]，README 也这样说明 [2]。', [
      file('src/refund.ts', 2, 3),
      file('README.md', 3, 3),
    ]),
  ]);

  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto(`/knowledge?projectId=${project.id}`);
  await expect(page.getByRole('heading', { name: '关于这个项目，你想了解什么？' })).toBeVisible();
  const sourceToggle = page.getByRole('button', { name: /将从 代码 · 文档 · 项目设计（1） 中查找依据 · 网络检索关闭/ });
  await sourceToggle.click();
  const sources = page.getByRole('group', { name: '资料来源' });
  await expect(sources.getByRole('checkbox', { name: '项目设计（1）' })).toBeChecked();
  await expect(sources.getByRole('checkbox', { name: /^数据库（0）/ })).toBeDisabled();
  await expect(sources.getByText('这个项目没有关联数据库', { exact: false })).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-theme', ThemeId.Codex);
  await sources.screenshot({ path: info.outputPath('knowledge-sources-codex.png'), animations: 'disabled' });
  await patchSettings(request, { 'ui.theme': ThemeId.Dracula });
  await expect(page.locator('html')).toHaveAttribute('data-theme', ThemeId.Dracula);
  await sources.screenshot({ path: info.outputPath('knowledge-sources-dracula.png'), animations: 'disabled' });
  await patchSettings(request, { 'ui.theme': ThemeId.Codex });
  await expect(page.locator('html')).toHaveAttribute('data-theme', ThemeId.Codex);
  await sourceToggle.click();
  await page.getByRole('button', { name: '问答权限 · 始终询问' }).click();
  await page
    .getByRole('group', { name: '问答权限' })
    .getByRole('button', { name: /帮我批准/ })
    .click();
  await page.getByLabel('向项目提问').fill('退款金额在哪里四舍五入？');
  await page.getByLabel('向项目提问').press('Enter');

  await expect(page).toHaveURL(/\/knowledge\/[0-9a-f-]+/);
  await expect(page.getByRole('button', { name: '问答权限 · 帮我批准' })).toBeVisible();
  const turn = page.getByTestId('knowledge-turn').first();
  await expect(turn).toContainText('退款金额在哪里四舍五入？');
  await expect(turn).toContainText('退款清算模块的 refund() 将净额四舍五入到分');
  await expect(turn.getByRole('button', { name: '引用 1' })).toBeVisible();
  const conversationId = new URL(page.url()).pathname.split('/').at(-1);
  const detail = await request.get(`${API_BASE}/knowledge/conversations/${conversationId}`, { headers: AUTH });
  await expect(detail).toBeOK();
  const conversation = getKnowledgeOp.output.parse(await detail.json());
  expect(conversation.sources).toEqual({ code: true, docs: true, design: true, database: false, web: false });
  const [firstTurn] = conversation.turns;
  if (firstTurn === undefined) throw new Error('Missing first knowledge turn');
  const transcript = await request.get(`${API_BASE}/attempts/${firstTurn.attempt.id}/transcript`, { headers: AUTH });
  await expect(transcript).toBeOK();
  const firstMessage = transcriptPageSchema
    .parse(await transcript.json())
    .entries.find((entry) => entry.kind === TranscriptEntryKind.UserMessage);
  expect(firstMessage?.data.text).toContain('- Project design: yes');
  expect(firstMessage?.data.text).toContain('<project-design-context>');
  expect(firstMessage?.data.text).toContain(savedDesign.title);
  expect(firstMessage?.data.text).toContain(savedDesign.commitSha);
  expect(firstMessage?.data.text).not.toContain('退款清算模块');
  // Folded once answered: one read; open shows what the researcher did, the calls in a row folded (25 §4.3).
  const process = turn.getByTestId('research-process');
  const toggle = process.getByRole('button', { name: /研究过程/ });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(process).toContainText('读取 1 份原文');
  await toggle.click();
  await process.getByTestId('stream-group').getByRole('button').click();
  await expect(process).toContainText('搜索Math.round');
  await expect(process).toContainText('src/refund.ts');

  await turn.getByRole('button', { name: '引用 1' }).click();
  const panel = page.getByRole('complementary', { name: '引用原文' });
  await expect(panel).toContainText('src/refund.ts · 第 2–3 行');
  const lines = panel.getByTestId('citation-lines');
  await expect(lines.locator('[data-cited="true"]')).toHaveCount(2);
  await expect(lines.locator('[data-cited="true"]').last()).toContainText('Math.round(net * 100) / 100');
  await expect(turn.getByRole('button', { name: '引用 1' })).toHaveAttribute('aria-pressed', 'true');
  for (const [theme, tone] of [
    [ThemeId.Codex, 'light'],
    [ThemeId.Default, 'dark'],
  ] as const) {
    await patchSettings(request, { 'ui.theme': theme });
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await expect(panel).toBeVisible();
    await expect(lines.locator('[data-cited="true"]').last()).toContainText('Math.round(net * 100) / 100');
    await page.screenshot({ path: info.outputPath(`knowledge-design-citation-${tone}.png`), animations: 'disabled' });
  }
  await panel.getByRole('button', { name: '下一处' }).click();
  await expect(panel).toContainText('README.md · 第 3 行');
  await expect(lines.locator('[data-cited="true"]')).toHaveText(/Refunds are rounded to cents\./);
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();

  await page.getByRole('button', { name: '问答权限 · 帮我批准' }).click();
  const permissions = page.getByRole('group', { name: '问答权限' });
  const full = permissions.getByRole('button', { name: /完全访问/ });
  await expect(full).toContainText('自动批准当前范围内所有新的权限请求');
  await full.click();
  await expect(page.getByRole('button', { name: '问答权限 · 完全访问' })).toBeEnabled();
  await expect(page.getByText(/将从 代码 · 文档 · 项目设计（1） 中查找依据 · 网络检索关闭/)).toBeVisible();
  await expect(page.getByRole('button', { name: /将从 代码 · 文档 · 项目设计（1） 中查找依据/ })).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('button', { name: '问答权限 · 完全访问' })).toBeEnabled();

  await queueResearchTurn(request, project, [
    answer('手续费 `fee` 先从金额中扣除 [1]。', [file('src/refund.ts', 2, 2)]),
  ]);
  await page.getByLabel('向项目提问').fill('手续费在四舍五入之前还是之后扣？');
  await page.getByLabel('向项目提问').press('Enter');
  const second = page.getByTestId('knowledge-turn').nth(1);
  await expect(second).toContainText('手续费 fee 先从金额中扣除');
  await expect(page.getByText(/将从 代码 · 文档 · 项目设计（1） 中查找依据/)).toBeVisible();

  await page.getByRole('link', { name: '对话记录' }).click();
  const row = page.getByTestId('knowledge-history-row').filter({ hasText: '退款金额在哪里四舍五入？' });
  await expect(row).toContainText('2 轮');
  await expect(row).toContainText('1 处引用');
  await row.click();
  await expect(page.getByTestId('knowledge-turn')).toHaveCount(2);
  expect((await design.read()).runs.map(({ id }) => id)).toEqual(designRuns);
});

test('只选项目设计也可提问，并保存页面的显式选择', async ({ page, request }) => {
  const project = await createProject(request, null);
  await queueResearchTurn(request, project, [
    { type: 'callTool', name: McpToolName.SearchDesigns, args: {} },
    answer('项目里暂无保存的设计。', []),
  ]);

  await page.goto('/knowledge?projectId=' + project.id);
  await page.getByRole('button', { name: /将从 代码 · 文档 · 项目设计（0） 中查找依据/ }).click();
  const sources = page.getByRole('group', { name: '资料来源' });
  await sources.getByRole('checkbox', { name: '代码' }).uncheck();
  await sources.getByRole('checkbox', { name: '文档' }).uncheck();
  await page.getByLabel('向项目提问').fill('这个项目有哪些已保存的设计？');
  await page.getByLabel('向项目提问').press('Enter');
  await expect(page.getByTestId('knowledge-turn')).toContainText('项目里暂无保存的设计。');

  const conversationId = new URL(page.url()).pathname.split('/').at(-1);
  const detail = await request.get(API_BASE + '/knowledge/conversations/' + conversationId, { headers: AUTH });
  await expect(detail).toBeOK();
  const conversation = getKnowledgeOp.output.parse(await detail.json());
  expect(conversation.sources).toEqual({ code: false, docs: false, design: true, database: false, web: false });
  const [turn] = conversation.turns;
  if (turn === undefined) throw new Error('Missing design-only research turn');
  const transcript = await request.get(API_BASE + '/attempts/' + turn.attempt.id + '/transcript', { headers: AUTH });
  await expect(transcript).toBeOK();
  expect(transcriptPageSchema.parse(await transcript.json()).entries).toContainEqual(
    expect.objectContaining({
      kind: TranscriptEntryKind.ToolResult,
      data: expect.objectContaining({ tool: MCP_TOOL_PREFIX + McpToolName.SearchDesigns, status: 'completed' }),
    }),
  );
});

test('J13 对助手提问 → 正在查资料 → 带引用的回答 → 点引用看原文 → 卡片打开知识问答对话', async ({ page, request }) => {
  const project = await createProject(request, null);
  mkdirSync(join(project.repoPath, 'src'));
  writeFileSync(join(project.repoPath, 'src/refund.ts'), REFUND);
  await queueAssistantTurn(request, [
    deferredAppTool('knowledge_ask', {
      projectId: project.id,
      question: '退款在哪里四舍五入？',
      sources: { code: true, docs: true, database: false, web: false },
    }),
    { type: 'text', text: '我去查一下资料，稍等。' },
  ]);
  // The researcher waits for a permission until the assistant's next turn is queued: that turn needs the ids.
  await queueResearchTurn(request, project, [
    { type: 'tool', tool: 'read', input: { filePath: join(project.repoPath, 'src/refund.ts') } },
    { type: 'permission', permission: 'bash', patterns: ['ls src'] },
    answer('退款在 `refund()` 中四舍五入到分 [1]。', [file('src/refund.ts', 3, 3)]),
  ]);

  // Away from home, where ⌘J goes to the page's own input (D112).
  await page.goto('/settings');
  // The shell's shortcuts listen once the page has rendered.
  await expect(page.getByRole('main').getByRole('heading', { name: '设置', exact: true })).toBeVisible();
  await page.keyboard.press('ControlOrMeta+j');
  const panel = page.getByRole('complementary', { name: '应用助手' });
  await newConversation(panel);
  await panel.getByLabel('发给助手的消息').fill('退款在哪里四舍五入？');
  await panel.getByLabel('发给助手的消息').press('ControlOrMeta+Enter');
  await expect(panel).toContainText('我去查一下资料，稍等。');

  const list = await (
    await request.get(`${API_BASE}/knowledge/conversations?projectId=${project.id}`, { headers: AUTH })
  ).json();
  const id: string = list.items[0].id;
  const detail = await (await request.get(`${API_BASE}/knowledge/conversations/${id}`, { headers: AUTH })).json();
  const turnId: string = detail.turns[0].id;
  const card = panel.getByTestId('entity-card');
  await expect(card).toHaveAttribute('data-status', 'run');
  await expect(card).toContainText('研究中');
  await expect(card).toContainText(project.name);
  await expect(card.getByText('代码', { exact: true })).toBeVisible();
  await expect(card.getByText('文档', { exact: true })).toBeVisible();
  await expect(card.getByRole('button', { name: /去处理/ })).toBeVisible();
  await queueAssistantTurn(request, [
    {
      type: 'text',
      text: `退款在 \`refund()\` 中四舍五入到分 [[1]](/knowledge/${id}?turn=${turnId}&cite=1)。[在知识问答中查看](/knowledge/${id})`,
    },
  ]);
  const inbox = await (await request.get(`${API_BASE}/inbox?status=open`, { headers: AUTH })).json();
  const permission = inbox.items.find(
    (item: { kind: string; payload: { patterns?: string[] } }) =>
      item.kind === 'permission' && item.payload.patterns?.includes('ls src'),
  );
  const resolved = await request.post(`${API_BASE}/inbox/${permission.id}/resolve`, {
    headers: AUTH,
    data: { response: { decision: 'once' } },
  });
  expect(resolved.ok()).toBe(true);

  await expect(card).toHaveAccessibleName('知识问答对话：退款在哪里四舍五入？');
  await expect(card).toBeVisible();
  await expect(card).toContainText('退款在哪里四舍五入？');
  await expect(card).toContainText('已回答');
  await expect(card).toContainText('1 轮 · 1 处引用');
  await expect(card).toContainText('退款在 refund() 中四舍五入到分');
  await expect(card.getByRole('button', { name: /去处理/ })).toHaveCount(0);
  await expect(panel.getByRole('link', { name: /在知识问答中查看/ })).toContainText('1 处引用');
  await expect(panel.getByRole('link', { name: '引用 1' })).toHaveText('1');
  await expect(panel).toContainText('退款在 refund() 中四舍五入到分');
  await panel.getByRole('link', { name: '引用 1' }).click();
  const source = page.getByRole('complementary', { name: '引用原文' });
  await expect(source.getByTestId('citation-lines').locator('[data-cited="true"]')).toContainText('Math.round');
  await expect(panel).toBeVisible();

  await page.getByRole('main').getByRole('link', { name: '返回原讨论' }).click();
  await page.getByTestId('home-messages').getByTestId('entity-card').getByRole('button', { name: '打开' }).click();
  await expect(page).toHaveURL(
    (url) =>
      url.pathname === `/knowledge/${id}` &&
      url.searchParams.get('turn') === turnId &&
      url.searchParams.get('cite') === '1',
  );
  await expect(source).toBeVisible();
  await expect(page.getByTestId('knowledge-turn')).toContainText('退款在 refund() 中四舍五入到分');
});

test('J14 回答流式出现：引用先待核对、提交通过后可点击；换模型续问，对话与记录显示模型', async ({ page, request }) => {
  const project = await createProject(request, null);
  mkdirSync(join(project.repoPath, 'src'));
  writeFileSync(join(project.repoPath, 'src/refund.ts'), REFUND);
  const text = '退款在 `refund()` 中四舍五入到分 [1]。';
  // The permission holds the turn after the draft is written, before the answer is submitted.
  await queueResearchTurn(request, project, [
    { type: 'tool', tool: 'read', input: { filePath: join(project.repoPath, 'src/refund.ts') } },
    { type: 'text', text },
    { type: 'permission', permission: 'bash', patterns: ['ls src/refund'] },
    answer(text, [file('src/refund.ts', 3, 3)]),
  ]);

  await page.goto(`/knowledge?projectId=${project.id}`);
  await page.getByLabel('模型').selectOption({ label: 'Fake Model 2' });
  await page.getByLabel('向项目提问').fill('退款金额怎样取整？');
  await page.getByLabel('向项目提问').press('Enter');

  const turn = page.getByTestId('knowledge-turn').first();
  const draft = turn.getByTestId('answer-draft');
  await expect(draft).toContainText('退款在 refund() 中四舍五入到分');
  await expect(draft).toContainText('正在写回答 · 引用待核对');
  const pendingApproval = turn.getByText('研究员想运行一条只读白名单以外的命令，等待你允许。', { exact: true });
  await expect(pendingApproval).toBeVisible();
  await page.getByRole('button', { name: '问答权限 · 始终询问' }).click();
  await page
    .getByRole('group', { name: '问答权限' })
    .getByRole('button', { name: /帮我批准/ })
    .click();
  await expect(page.getByRole('button', { name: '问答权限 · 帮我批准' })).toBeEnabled();
  await expect(pendingApproval).toBeVisible();
  await expect(draft.getByTitle(/待核对/)).toHaveText('1');
  await expect(turn.getByRole('button', { name: '引用 1' })).toHaveCount(0);
  await expect(turn).toContainText('opencode/fake-model-2');

  const inbox = await (await request.get(`${API_BASE}/inbox?status=open`, { headers: AUTH })).json();
  const permission = inbox.items.find(
    (item: { kind: string; payload: { patterns?: string[] } }) =>
      item.kind === 'permission' && item.payload.patterns?.includes('ls src/refund'),
  );
  await request.post(`${API_BASE}/inbox/${permission.id}/resolve`, {
    headers: AUTH,
    data: { response: { decision: 'once' } },
  });
  await expect(turn.getByRole('button', { name: '引用 1' })).toBeVisible();
  await expect(draft).toHaveCount(0);

  await queueResearchTurn(request, project, [answer('手续费先扣 [1]。', [file('src/refund.ts', 2, 2)])]);
  await expect(page.getByLabel('模型')).toHaveValue('opencode/fake-model-2');
  await page.getByLabel('模型').selectOption({ label: 'Fake Model' });
  await page.getByLabel('向项目提问').fill('手续费什么时候扣？');
  await page.getByLabel('向项目提问').press('Enter');
  const second = page.getByTestId('knowledge-turn').nth(1);
  await expect(second.getByRole('button', { name: '引用 1' })).toBeVisible();
  await expect(second).toContainText('opencode/fake-model');
  await expect(second).not.toContainText('fake-model-2');

  // Straight to another conversation on the same route (as an in-app link does): its picker follows its latest turn.
  await queueResearchTurn(request, project, [answer('先扣手续费 [1]。', [file('src/refund.ts', 2, 2)])]);
  const other = await (
    await request.post(`${API_BASE}/knowledge/conversations`, {
      headers: AUTH,
      data: {
        projectId: project.id,
        question: '手续费在哪里扣？',
        sources: { code: true, docs: true, database: false, web: false },
        model: 'opencode/fake-model-2',
      },
    })
  ).json();
  const here = new URL(page.url()).pathname;
  const goInApp = (path: string) =>
    page.evaluate((to) => {
      window.history.pushState({}, '', to);
      window.dispatchEvent(new PopStateEvent('popstate'));
    }, path);
  // Both conversations cached first, then back to the other one.
  await goInApp(`/knowledge/${other.id}`);
  await expect(page.getByTestId('knowledge-turn').first()).toContainText('手续费在哪里扣？');
  await goInApp(here);
  await expect(page.getByLabel('模型')).toHaveValue('opencode/fake-model');
  await goInApp(`/knowledge/${other.id}`);
  await expect(page.getByTestId('knowledge-turn').first()).toContainText('手续费在哪里扣？');
  await expect(page.getByLabel('模型')).toHaveValue('opencode/fake-model-2');
  await goInApp(here);

  await page.getByRole('link', { name: '对话记录' }).click();
  const row = page.getByTestId('knowledge-history-row').filter({ hasText: '退款金额怎样取整？' });
  await expect(row).toContainText('opencode/fake-model');
  await expect(row).not.toContainText('fake-model-2');
});

test('J31 读取和引用内网网页，选取网页与代码资料创建任务', async ({ page, request }, testInfo) => {
  const site = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<title>退款规范</title><h1>退款规范</h1><p>退款金额四舍五入到分，手续费先扣。</p>');
  });
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
  const address = site.address();
  if (address === null || typeof address === 'string') throw new Error('Expected a TCP address');
  const url = `http://127.0.0.1:${address.port}/refunds`;
  try {
    const project = await createProject(request, null);
    writeFileSync(join(project.repoPath, 'refund.ts'), REFUND);
    writeFileSync(join(project.repoPath, 'extra.txt'), '不随任务带入的细节\n');
    const knowledgeText = '规范要求四舍五入到分 [1]，实现位于退款函数 [2]。附加信息 [3]。';
    await queueResearchTurn(request, project, [
      { type: 'callTool', name: 'browser_open', args: { url } },
      answer(knowledgeText, [
        { type: 'web', url, title: '退款规范' },
        file('refund.ts', 2, 3),
        file('extra.txt', 1, 1),
      ]),
    ]);
    const asked = await request.post(`${API_BASE}/knowledge/conversations`, {
      headers: AUTH,
      data: {
        projectId: project.id,
        question: '退款怎么取整？',
        sources: { code: true, docs: true, database: false, web: true },
      },
    });
    const conversation = await asked.json();

    await page.goto(`/knowledge/${conversation.id}`);
    const turn = page.getByTestId('knowledge-turn').first();
    await turn.getByRole('button', { name: '引用 1' }).click();
    const panel = page.getByRole('complementary', { name: '引用原文' });
    await expect(panel.getByRole('link', { name: '在浏览器中打开' })).toBeVisible();
    await expect(panel.getByTestId('page-excerpt')).toContainText('退款金额四舍五入到分，手续费先扣。');
    await page.keyboard.press('Escape');

    const fromAnswer = turn.getByRole('button', { name: '据此开始任务' });
    const draft = page.getByRole('dialog', { name: '据此开始任务' });
    await fromAnswer.click();
    await draft.getByRole('button', { name: '取消' }).click();
    await expect(draft).toBeHidden();
    const before = await (await request.get(`${API_BASE}/tasks?projectId=${project.id}`, { headers: AUTH })).json();
    expect(before.items).toHaveLength(0);

    await fromAnswer.click();
    const raw = draft.getByRole('textbox', { name: '回答原文' });
    await raw.evaluate((element, to) => {
      if (!(element instanceof HTMLTextAreaElement)) throw new Error('Expected answer textarea');
      element.setSelectionRange(0, to);
    }, knowledgeText.indexOf('附加信息'));
    await draft.getByRole('button', { name: '带入所选文字' }).click();
    await draft.getByRole('checkbox', { name: /引用 3/ }).uncheck();
    await draft.getByRole('textbox', { name: '需求', exact: true }).fill('实现按分取整的退款');
    await draft.getByRole('combobox', { name: '流程', exact: true }).selectOption('bugfix');
    await page.screenshot({ path: testInfo.outputPath('knowledge-material-light.png') });
    const snapshotted = page.waitForResponse(
      (response) => response.request().method() === 'POST' && response.url().endsWith('/task-material'),
    );
    await draft.getByRole('button', { name: '进入任务表单' }).click();
    const material = await (await snapshotted).json();
    await expect(page.getByRole('main').getByRole('button', { name: '项目', exact: true })).toHaveAccessibleDescription(
      project.name,
    );
    await expect(page.getByLabel('需求', { exact: true })).toHaveValue('实现按分取整的退款');
    await page.getByRole('button', { name: /换一个流程/ }).click();
    await page.getByRole('button', { name: '新功能开发', exact: true }).click();
    await expect(page.getByRole('button', { name: `查看 ${material.name}` })).toBeVisible();
    await queueTurn(request, project, { agent: 'aw-planner' }, [
      {
        type: 'callTool',
        name: 'submit_plan',
        args: {
          summary: '依据快照修改退款计算',
          nodes: [
            { key: 'refund', title: '修改退款取整', role: 'developer', instructions: '按分取整' },
            {
              key: 'final_verify',
              title: '整体验证',
              role: 'developer',
              instructions: '核对退款结果',
              depends_on: ['refund'],
            },
          ],
        },
      },
    ]);
    const options = page.getByRole('button', { name: '更多选项' });
    await options.click();
    await page.getByRole('switch', { name: '运行前让我确认计划' }).check();
    await options.click();
    await page.getByLabel('需求', { exact: true }).press('ControlOrMeta+Enter');
    await expect(page).toHaveURL(/\/tasks\/[0-9a-f-]+$/);
    await expect(page.getByRole('button', { name: '确认并开始' })).toBeVisible({ timeout: TASK_RUN_TIMEOUT_MS });
    const taskUrl = page.url();
    await page.getByRole('button', { name: `查看 ${material.name}` }).click();
    const snapshot = page.getByRole('dialog', { name: material.name });
    await expect(snapshot).toContainText('退款金额四舍五入到分，手续费先扣');
    await expect(snapshot).toContainText('refund.ts:2-3');
    await expect(snapshot).not.toContainText('extra.txt');
    await expect(snapshot).not.toContainText('附加信息');
    await patchSettings(request, { 'ui.theme': 'default' });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'default');
    await page.screenshot({ path: testInfo.outputPath('knowledge-material-dark.png') });
    await snapshot.getByRole('button', { name: '关闭' }).click();
    await page.getByRole('link', { name: '查看来源问答' }).click();
    await expect(page).toHaveURL(new RegExp(`/knowledge/${conversation.id}\\?turn=${material.origin.turnId}$`));
    await expect(turn).toContainText('规范要求四舍五入到分');

    const removed = await request.delete(`${API_BASE}/knowledge/conversations/${conversation.id}`, { headers: AUTH });
    expect(removed.ok()).toBe(true);
    await page.goto(taskUrl);
    await page.getByRole('button', { name: `查看 ${material.name}` }).click();
    await expect(snapshot).toContainText('refund.ts:2-3');
    const taskId = new URL(taskUrl).pathname.split('/').at(-1);
    await request.post(`${API_BASE}/tasks/${taskId}/cancel`, { headers: AUTH, data: {} });
  } finally {
    site.close();
  }
});

test('项目设计引用保留原摘录并打开改写后的章节', async ({ page, request }, info) => {
  const project = await createProject(request, null);
  mkdirSync(join(project.repoPath, 'src'));
  writeFileSync(join(project.repoPath, 'src/refund.ts'), REFUND);
  git(project.repoPath, 'add', 'src/refund.ts');
  git(project.repoPath, 'commit', '-m', 'Add refund implementation');
  const title = '退款清算模块';
  const excerpt = '退款金额先扣除手续费，再按分取整。';
  const revised = '退款金额先扣除手续费，再按分取整，最后记录清算流水。';
  const design = await readyModuleDesign(request, project, { path: 'src/refund.ts', title, summary: excerpt });
  const savedDesign = await design.read();
  const [section] = savedDesign.sections;
  if (section === undefined) throw new Error('Missing design section');
  const sectionUrl = `${API_BASE}/designs/${design.id}/sections/${section.id}`;
  const initial = await request.post(`${sectionUrl}/read`, { headers: AUTH, data: { projectId: project.id } });
  await expect(initial).toBeOK();
  const { contentVersion } = readProjectDesignSectionOp.output.parse(await initial.json());
  await queueResearchTurn(request, project, [
    { type: 'callTool', name: McpToolName.ReadDesignSection, args: { designId: design.id, sectionId: section.id } },
    answer('退款的金额口径见设计章节 [1]。', [
      { type: 'design', designId: design.id, sectionId: section.id, contentVersion, excerpt },
    ]),
  ]);

  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto(`/knowledge?projectId=${project.id}`);
  await page.getByLabel('向项目提问').fill('设计中，退款金额如何确定？');
  // 默认选择代码和文档，须等项目主目录可用后再用键盘发送。
  await expect(page.getByRole('button', { name: '发送', exact: true })).toBeEnabled();
  await page.getByLabel('向项目提问').press('Enter');
  await page.getByRole('button', { name: '引用 1' }).click();
  const panel = page.getByRole('complementary', { name: '引用原文' });
  await expect(panel).toContainText(excerpt);

  await expect(
    await request.post(`${API_BASE}/dev/fake-opencode/scripts`, {
      headers: AUTH,
      data: {
        match: { title: savedDesign.title, agent: OPENCODE_AGENT_NAME.designer },
        steps: [
          {
            type: 'callTool',
            name: McpToolName.SubmitDesignSection,
            args: {
              sectionId: section.id,
              summary: revised,
              blocks: [{ type: 'markdown', markdown: revised }],
              files: [{ relPath: 'src/refund.ts', responsibility: revised, symbols: [] }],
              diagrams: [],
            },
          },
        ],
      },
    }),
  ).toBeOK();
  await expect(
    await request.post(`${sectionUrl}/revise`, { headers: AUTH, data: { instruction: '补充清算流水' } }),
  ).toBeOK();
  await expect(panel).toContainText('原文已更新');
  await expect(panel.getByText(excerpt, { exact: true })).toBeVisible();
  await expect(panel.getByText(revised, { exact: true })).toHaveCount(0);
  for (const theme of [ThemeId.Codex, ThemeId.Dracula]) {
    await patchSettings(request, { 'ui.theme': theme });
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await panel.screenshot({ path: info.outputPath(`design-citation-${theme}.png`), animations: 'disabled' });
  }
  await panel.getByRole('link', { name: '打开设计章节' }).click();
  await expect(page).toHaveURL(new RegExp(`targetId=${section.id}`));
  await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
  await expect(page.getByText(revised, { exact: true }).first()).toBeVisible();
});
