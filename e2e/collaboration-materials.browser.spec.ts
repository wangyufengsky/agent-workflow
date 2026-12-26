import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getKnowledgeOp, listCollaborationsOp, ThemeId } from '@aw/shared';
import { expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import {
  amended,
  answer,
  citeAndAsk,
  editSlide,
  expectDraft,
  file,
  firstPage,
  holdReply,
  initial,
  inquiry,
  openBeside,
  outline,
  secondPage,
  subject,
  summary,
  updated,
} from './collaboration-samples.ts';
import { askFromBuild, buildWorkspace } from './development-samples.ts';
import { API_BASE, AUTH } from './env.ts';
import {
  createProject,
  git,
  MIN_WINDOW,
  patchSettings,
  queueAssistantTurn,
  queueResearchTurn,
  queueWriterTurn,
} from './helpers.ts';

test('C04 从空白会话选资料，取消时保留草稿，提交后在原问答追问，编辑同份 PPT', async ({ page, request }, info) => {
  const project = await createProject(request, null);
  writeFileSync(join(project.repoPath, file), initial);
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto(`/?assistantProjectId=${project.id}`);
  const create = async (name: string, fromComposer = false) => {
    if (fromComposer) {
      await page.getByRole('main').getByRole('button', { name: '添加资料与上下文', exact: true }).click();
      await page.getByRole('menuitem', { name: '发起协作' }).click();
      await page.getByRole('dialog', { name: '发起协作' }).getByRole('button', { name, exact: true }).click();
    } else {
      await page.getByRole('button', { name, exact: true }).click();
      await expect(page.getByRole('dialog', { name: '发起协作' })).toHaveCount(0);
    }
    return page.getByRole('dialog', { name, exact: true });
  };
  const form = await create('知识问答');
  await expect(form.getByRole('combobox', { name: '项目', exact: true })).toHaveValue(project.id);
  await form.getByLabel('向项目提问').fill(inquiry);
  await form.getByRole('button', { name: /将从 代码/ }).click();
  await expect(page.getByText('这个项目没有关联数据库', { exact: false })).toBeVisible();
  await page.getByRole('checkbox', { name: '文档' }).uncheck();
  await page.getByRole('checkbox', { name: /项目设计/ }).uncheck();
  await form.getByRole('button', { name: '取消' }).click();
  await expect(page).not.toHaveURL(/conversation=/);
  await create('知识问答');
  await expect(form.getByLabel('向项目提问')).toHaveValue(inquiry);
  await expect(form.getByRole('button', { name: /将从 代码 中查找依据/ })).toBeVisible();
  for (const next of [false, true]) {
    await queueResearchTurn(request, project, [{ type: 'callTool', name: 'submit_answer', args: answer(next) }]);
  }
  await queueAssistantTurn(request, [{ type: 'text', text: '已收到知识问答结论。' }]);
  await form.getByRole('button', { name: '发送', exact: true }).click();
  const knowledge = page.getByRole('complementary', { name: '知识问答' });
  const reply = await holdReply(page, API_BASE + '/knowledge/conversations/*/turns');
  await citeAndAsk(knowledge, 'keyboard');
  await expect(page.getByTestId('home-messages').getByText('已收到知识问答结论。')).toHaveCount(1);
  const owner = new URL(page.url()).searchParams.get('conversation');
  expect(owner).toBeTruthy();
  const items = async () => {
    const response = await request.get(`${API_BASE}/assistant/collaborations?id=${owner}`, { headers: AUTH });
    await expect(response).toBeOK();
    return listCollaborationsOp.output.parse(await response.json()).items;
  };
  expect(await items()).toMatchObject([
    { kind: 'knowledge_conversation', projectId: project.id, conversationId: owner },
  ]);
  await page.setViewportSize({ width: 1440, height: 510 });
  const reading = knowledge.getByTestId('knowledge-turn').last();
  const activeTurn = (await reading.getAttribute('id'))?.replace('knowledge-answer-', '');
  await reading.evaluate((turn) => turn.scrollIntoView({ block: 'start' }));
  try {
    await reply.received;
    await knowledge.getByRole('link', { name: '打开完整问答' }).click();
    await expect(page.getByTestId('knowledge-turn')).toHaveCount(2);
    await expect(knowledge).toHaveCount(0);
  } finally {
    reply.release();
  }
  expect(new URL(page.url()).searchParams.get('turn')).toBe(activeTurn);
  await page.setViewportSize({ width: 1440, height: 960 });
  await expect(page.getByLabel('向项目提问')).toHaveValue('');
  const parent = page.getByRole('complementary', { name: '应用助手' });
  const askParent = page.getByRole('button', { name: '问主助手', exact: true });
  const parentInput = parent.getByLabel('发给助手的消息');
  await page.getByTestId('knowledge-turn').first().getByRole('button', { name: '引用 1' }).click();
  const cited = new URL(page.url());
  await askParent.click();
  await parent.getByRole('button', { name: /移除引用 问答 · 第 1 轮 · 引用 1/ }).click();
  // 显式改用问答原有交接入口，接收方也应切到来源会话。
  await page.getByTestId('knowledge-turn').first().getByRole('button', { name: '交给助手' }).click();
  await expect(parent.getByTestId('assistant-recipient')).toHaveCount(0);
  await expect(parent).toContainText('把结论整理成任务草案');
  await parent.getByRole('button', { name: '收起助手' }).click();
  await expect(page).toHaveURL(cited.href);
  await page.getByRole('link', { name: '返回原讨论' }).click();
  await expect(knowledge.getByTestId('knowledge-turn')).toHaveCount(2);
  await page
    .getByTestId('related-work')
    .getByRole('button', { name: new RegExp(inquiry) })
    .click();
  await expect(page).toHaveURL(cited.href);
  await page.getByRole('link', { name: '返回原讨论' }).click();
  await page.getByLabel('告诉助手，或开始任务', { exact: true }).fill('为清算同事做一份介绍\n原讨论里的退款案例');
  const deckForm = await create('制作 PPT', true);
  await expect(deckForm.getByLabel('这份 PPT 讲什么')).toHaveValue('为清算同事做一份介绍');
  await expect(deckForm.getByRole('list', { name: '资料' })).toContainText('原讨论里的退款案例');
  await deckForm.getByLabel('这份 PPT 讲什么').fill(subject);
  await deckForm.getByRole('button', { name: '文字或文件' }).click();
  await deckForm.getByLabel('添加文字').fill('退款开关');
  await deckForm.getByRole('button', { name: '添加', exact: true }).click();
  await expect(deckForm.getByRole('list', { name: '资料' })).toContainText('退款开关');
  await queueWriterTurn(request, project, [{ type: 'error', name: 'APIError', message: '大纲生成服务不可用' }]);
  await deckForm.getByRole('button', { name: '生成大纲' }).click();
  const deck = page.getByRole('complementary', { name: 'PPT' });
  const cards = page.getByTestId('home-messages').getByTestId('entity-card');
  await expect(deck.getByRole('button', { name: '重试', exact: true })).toBeVisible();
  const result = cards.filter({ hasText: subject });
  await expect(result.getByRole('button', { name: /查看并重试/ })).toBeVisible();
  await openBeside(cards.filter({ hasText: inquiry }));
  await expect(knowledge.getByTestId('knowledge-turn')).toHaveCount(2);
  await result.getByRole('button', { name: /查看并重试/ }).click();
  await queueWriterTurn(request, project, [{ type: 'callTool', name: 'submit_outline', args: outline }]);
  await deck.getByRole('button', { name: '重试', exact: true }).click();
  await expect(deck.getByLabel('按大纲跳转').getByRole('button')).toHaveCount(2);
  await expect(result).toHaveAttribute('data-status', 'wait');
  await expect(result).toContainText(project.name);
  await expect(result.getByRole('progressbar')).toHaveAttribute('aria-valuemax', '2');
  await expect(result.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '0');
  await openBeside(cards.filter({ hasText: inquiry }));
  await result.getByRole('button', { name: /去确认/ }).click();
  await queueWriterTurn(
    request,
    project,
    [firstPage, secondPage].map((args) => ({ type: 'callTool', name: 'submit_slide', args })),
  );
  await deck.getByRole('button', { name: '确认大纲，开始制作' }).click();
  await editSlide(deck);
  await expect(result.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '2');
  await expect(result.getByRole('button', { name: /去确认/ })).toHaveCount(0);
  await deck.getByRole('button', { name: '上一页' }).click();
  await expect(deck.getByTestId('slide-canvas')).toContainText(subject);
  await deck.getByLabel('按大纲跳转').getByRole('button').nth(1).click();
  await expectDraft(deck);
  await openBeside(cards.filter({ hasText: inquiry }));
  await expect(knowledge.getByTestId('knowledge-turn')).toHaveCount(2);
  await openBeside(cards.filter({ hasText: subject }));
  await expectDraft(deck);
  await expect(page.getByRole('tablist', { name: '工作台标签' }).getByRole('tab')).toHaveCount(2);
  await cards.filter({ hasText: subject }).getByRole('button', { name: '打开' }).click();
  const target = new URL(page.url());
  await expect(page.getByLabel('标题', { exact: true })).toHaveValue(amended);
  await expect(page.getByLabel('要点（每行一条）')).toHaveValue(summary);
  expect(target.pathname).toBe('/ppt/' + (await items()).find((item) => item.kind === 'deck')?.id);
  expect(target.searchParams.get('slide')).toBeTruthy();
  await page.getByRole('link', { name: '返回原讨论' }).click();
  await expectDraft(deck);
  await deck.getByRole('button', { name: '保存本页' }).click();
  await expect(deck.getByLabel('标题', { exact: true })).toHaveCount(0);
  await expect(deck.getByTestId('slide-canvas')).toContainText(amended);
  await expect(deck.getByLabel('按大纲跳转').locator('button[aria-current="page"]')).toContainText(amended);
  const mainInput = page.getByLabel('告诉助手，或开始任务', { exact: true });
  await mainInput.fill('未发出的主会话草稿');
  const outgoing: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && /\/assistant\/conversations(?:\/[^/]+\/messages)?$/.test(r.url()))
      outgoing.push(r.url());
  });
  await deck.getByRole('link', { name: '打开完整 PPT' }).click();
  await expect(page.getByTestId('slide-canvas').filter({ hasText: summary }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: `第 2 页 ${amended}` })).toHaveAttribute('aria-current', 'true');
  await askParent.click();
  await expect(parentInput).toHaveValue('未发出的主会话草稿');
  // 之前交给助手的问答仍在原会话，当前页只需显示本次选中的文稿位置。
  await expect(parent.getByRole('region', { name: '交接来源' })).toHaveCount(0);
  const pinned = parent.getByRole('button', { name: /移除引用 PPT · 第 2 页/ });
  await expect(pinned).toBeVisible();
  const preview = page.getByRole('main').getByTestId('slide-canvas').filter({ hasText: summary }).last();
  await expect.poll(async () => (await preview.boundingBox())?.width).toBeGreaterThan(300);
  await page.screenshot({ path: info.outputPath('ask-page-two.png'), animations: 'disabled', scale: 'css' });
  await page.setViewportSize({ width: 1024, height: 700 });
  await expect(parent.getByTestId('assistant-recipient')).toBeInViewport({ ratio: 1 });
  await expect(pinned).toBeInViewport({ ratio: 1 });
  await expect(parentInput).toBeInViewport({ ratio: 1 });
  await expect(parentInput).toHaveValue('未发出的主会话草稿');
  await page.screenshot({ path: info.outputPath('ask-narrow.png'), animations: 'disabled', scale: 'css' });
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.getByRole('button', { name: `第 1 页 ${subject}` }).click();
  await expect(pinned).toBeVisible();
  await parent.getByRole('button', { name: '收起助手' }).click();
  await askParent.click();
  await expect(parentInput).toHaveValue('未发出的主会话草稿');
  await pinned.click();
  await expect(parent.getByRole('group', { name: '讨论引用' })).toHaveCount(0);
  await askParent.click();
  await parent.getByRole('button', { name: /移除引用 PPT · 第 1 页/ }).click();
  expect(outgoing).toEqual([]);
  await parentInput.fill('现在卡在哪？');
  await queueAssistantTurn(request, [{ type: 'text', text: '待确认的进度' }]);
  const plain = page.waitForRequest(
    (r) => r.method() === 'POST' && r.url().endsWith(`/assistant/conversations/${owner}/messages`),
  );
  await parentInput.press('Enter');
  expect((await plain).postDataJSON()).not.toHaveProperty('workRefs');
  await expect(parent).toContainText('待确认的进度');
  await page.getByRole('button', { name: `第 2 页 ${amended}` }).click();
  await askParent.click();
  await parentInput.fill('@退款');
  const options = parent.getByRole('listbox', { name: '选择要引用的工作' });
  await expect(options).toContainText('本次讨论');
  await options.getByRole('option', { name: /知识问答/ }).click();
  await expect(parent.getByRole('button', { name: /移除引用/ })).toHaveCount(2);
  await page.getByRole('button', { name: `第 1 页 ${subject}` }).click();
  await parentInput.fill('请核对我标注的两处。');
  await queueAssistantTurn(request, [{ type: 'text', text: '两项已经核对。' }]);
  // 服务端已接收但响应还在路上。用户先关闭侧栏，已发出的草稿与引用仍应一起清除。
  const send = await holdReply(page, API_BASE + '/assistant/conversations/' + owner + '/messages');
  const selected = page.waitForRequest(
    (r) => r.method() === 'POST' && r.url().endsWith(`/assistant/conversations/${owner}/messages`),
  );
  await parentInput.press('Enter');
  const sent = (await selected).postDataJSON();
  expect(sent.workRefs).toEqual([
    { kind: 'deck', id: target.pathname.split('/').pop(), slideId: target.searchParams.get('slide') },
    { kind: 'knowledge_conversation', id: cited.pathname.split('/').pop() },
  ]);
  expect(sent.context.params.slideId).toBe(new URL(page.url()).searchParams.get('slide'));
  expect(sent.context.params.slideId).not.toEqual(sent.workRefs[0].slideId);
  try {
    await send.received;
    await expect(parent).toContainText('两项已经核对。');
    await parent.getByRole('button', { name: '收起助手' }).click();
    await expect(page.getByTestId('assistant-recipient')).toHaveCount(0);
  } finally {
    send.release();
  }
  await page.getByRole('button', { name: `第 2 页 ${amended}` }).click();
  await page.getByRole('link', { name: '返回原讨论' }).click();
  await expect(page.getByTestId('home-messages')).toContainText('两项已经核对。');
  await expect(mainInput).toHaveValue('');
  await expect(page.getByRole('group', { name: '讨论引用' })).toHaveCount(0);
  await expect(deck.getByTestId('slide-canvas')).toContainText(summary);
  expect((await items()).map((x) => x.kind).sort()).toEqual(['deck', 'knowledge_conversation']);
});

test('09 · 主目录 Build 显示可用的当前分支，问答显式改选后读取相应目录的同名文件', async ({
  page,
  request,
  ownConversation,
}, info) => {
  const project = await createProject(request, null);
  const direct = await buildWorkspace(request, ownConversation, project.id, 'direct');
  const isolated = await buildWorkspace(request, ownConversation, project.id, 'isolated');
  git(project.repoPath, 'switch', '-c', 'feature/main-refund');
  writeFileSync(join(project.repoPath, file), updated);
  writeFileSync(join(isolated.workspace.directory, file), initial);
  await page.setViewportSize(MIN_WINDOW);
  await page.goto(`/?conversation=${direct.id}`);
  for (const choice of ['current', 'isolated', 'main']) {
    const current = choice === 'current';
    const workspace = choice === 'isolated' ? isolated.workspace : direct.workspace;
    const directory = workspace.directory;
    const selected = choice === 'main' ? '' : workspace.id;
    const branch = git(directory, 'branch', '--show-current');
    const form = await askFromBuild(page);
    const picker = form.getByRole('combobox', { name: '代码来源' });
    if (!current) await picker.selectOption(selected);
    await expect(picker).toHaveValue(selected);
    const option = picker.locator('option:checked');
    await expect(option).toContainText(branch);
    await expect(option).toBeEnabled();
    if (choice !== 'isolated') await expect(option).toContainText('项目主目录');
    if (current) await expect(option).toContainText('当前对话');
    await form.getByLabel('向项目提问').fill(inquiry);
    await patchSettings(request, { 'ui.theme': current ? ThemeId.Codex : ThemeId.Dracula });
    await expect(page.locator('html')).toHaveAttribute('data-theme', current ? ThemeId.Codex : ThemeId.Dracula);
    await picker.focus();
    await form.screenshot({ path: info.outputPath(`build-source-${choice}.png`), animations: 'disabled' });
    await queueResearchTurn(request, { ...project, repoPath: directory }, [
      { type: 'callTool', name: 'submit_answer', args: answer(true) },
    ]);
    const sent = page.waitForResponse(`${API_BASE}/assistant/collaborations/knowledge`);
    await form.getByRole('button', { name: '发送', exact: true }).press('Enter');
    const response = await sent;
    expect(response.status()).toBe(201);
    const { source, question } = response.request().postDataJSON();
    expect(source.id).toBe(direct.id);
    expect(question.projectId).toBe(project.id);
    expect(question.workspaceId).toBe(selected || undefined);
    expect(question.main).toBe(selected ? undefined : true);
    const panel = page.getByRole('complementary', { name: '知识问答' });
    await panel.getByRole('button', { name: '引用 1' }).click();
    await expect(panel.getByTestId('citation-lines')).toContainText(choice === 'isolated' ? initial : updated);
    const result = getKnowledgeOp.output.parse(await response.json());
    const stored = getKnowledgeOp.output.parse(
      await (await request.get(`${API_BASE}/knowledge/conversations/${result.id}`, { headers: AUTH })).json(),
    );
    expect(stored.project.repoPath).toBe(directory);
    expect(stored.turns[0]?.codeLocation).toEqual({ branch, head: git(directory, 'rev-parse', 'HEAD') });
    expect(stored.workspaceId).toBe(selected || undefined);
    await panel.getByTestId('citation-lines').press('Escape');
    await panel.getByRole('tab', { selected: true }).press('Delete');
  }
});
