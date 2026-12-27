import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getDeckOp, openDevelopmentConversationOp, ThemeId, workbenchNoteSchema } from '@aw/shared';
import { type APIRequestContext, expect, type Page } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import {
  answer,
  file,
  firstPage,
  holdReply,
  initial,
  inquiry,
  openBeside,
  outline,
  secondPage,
  subject,
} from './collaboration-samples.ts';
import { API_BASE, AUTH } from './env.ts';
import { createProject, patchSettings, queueAssistantTurn, queueResearchTurn, queueWriterTurn } from './helpers.ts';

async function madeDeck(page: Page, request: APIRequestContext, withThirdPage = false) {
  const plan = structuredClone(outline);
  const slides = [firstPage, secondPage];
  if (withThirdPage) {
    const title = '回访';
    const points = ['核对到账'];
    plan.slides.push({ layout: 'bullets', title, points });
    slides.push({ page: 3, content: { layout: 'bullets', title, bullets: points }, notes: '' });
  }
  const project = await createProject(request, null);
  await page.setViewportSize({ width: 1500, height: 900 });
  await page.goto(`/?assistantProjectId=${project.id}`);
  await page.getByRole('button', { name: 'PPT', exact: true }).click();
  const form = page.getByRole('dialog', { name: '制作 PPT' });
  await form.getByLabel('这份 PPT 讲什么').fill(subject);
  await queueWriterTurn(request, project, [{ type: 'callTool', name: 'submit_outline', args: plan }]);
  await form.getByRole('button', { name: '生成大纲' }).click();
  const deck = page.getByRole('complementary', { name: 'PPT' });
  const preview = deck.getByTestId('slide-canvas');
  const pages = deck.getByLabel('按大纲跳转').getByRole('button');
  const edit = deck.getByText('编辑这一页', { exact: true });
  const title = deck.getByLabel('标题', { exact: true });
  await expect(deck.getByText('大纲待确认')).toBeVisible();
  await expect(pages).toHaveCount(slides.length);
  await expect(preview).toHaveCount(0);
  await expect(edit).toHaveCount(0);
  await queueWriterTurn(
    request,
    project,
    slides.map((args) => ({ type: 'callTool', name: 'submit_slide', args })),
  );
  await deck.getByRole('button', { name: '确认大纲，开始制作' }).click();
  await expect(deck.getByText('已做好', { exact: true })).toBeVisible();
  await expect(preview).toContainText(subject);
  return { project, deck, preview, pages, edit, title };
}

test('分屏先展示当前页，键盘切页独立保留两页草稿，保存只更新当前页', async ({ page, request }, info) => {
  const { deck, preview, pages, edit, title } = await madeDeck(page, request);
  await expect(preview).toBeInViewport({ ratio: 0.99 });
  await expect(title).toHaveCount(0);
  await expect(pages.first()).toHaveAttribute('aria-current', 'page');
  await page.screenshot({ path: info.outputPath('preview.png'), scale: 'css' });
  await page.setViewportSize({ width: 1024, height: 700 });
  await expect(deck.getByRole('button', { name: '下一页' })).toBeInViewport({ ratio: 1 });
  await expect(deck.getByText('第 1 页，共 2 页')).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: info.outputPath('short.png'), scale: 'css' });
  await edit.press('Enter');
  await expect(title).toBeInViewport({ ratio: 1 });
  await expect(deck.getByRole('button', { name: '保存本页' })).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: info.outputPath('short-editing.png'), scale: 'css' });
  await title.fill('封面草稿');
  await edit.press('Enter');
  await expect(title).toHaveCount(0);
  await pages.last().press('Enter');
  await expect(preview).toContainText('全额退款');
  await expect(title).toHaveCount(0);
  await edit.click();
  await title.fill('第二页草稿');
  await pages.first().click();
  await expect(title).toHaveValue('封面草稿');
  await expect(preview).toContainText('封面草稿');
  await deck.getByRole('button', { name: '保存本页' }).click();
  await expect(preview).toContainText('封面草稿');
  await expect(pages.first()).toContainText('封面草稿');
  await expect(title).toHaveCount(0);
  await page.setViewportSize({ width: 1280, height: 700 });
  await pages.last().click();
  await expect(title).toHaveValue('第二页草稿');
  await expect(pages.last()).toHaveAttribute('aria-current', 'page');
  await expect(preview).toContainText('全额退款');
  await deck.getByRole('button', { name: '全屏', exact: true }).click();
  await expect(title).toHaveValue('第二页草稿');
  await deck.getByRole('button', { name: '还原分屏' }).click();
  await expect(title).toHaveValue('第二页草稿');
  await page.screenshot({ path: info.outputPath('editing.png'), scale: 'css' });
});

test('59-02 分屏只改标题，完整页 AI 更新后保存仍保留要点和讲稿', async ({ page, request }, info) => {
  const { project, deck, preview, pages, edit, title } = await madeDeck(page, request);
  await pages.last().click();
  await edit.press('Enter');
  const mine = '按支付方式退款';
  await title.fill(mine);
  await deck.getByRole('link', { name: '打开完整 PPT' }).click();
  await expect(page.getByLabel('标题', { exact: true })).toHaveValue(mine);
  const location = new URL(page.url());
  const url = `${API_BASE}/decks/${location.pathname.split('/').at(-1)}`;
  const slideId = location.searchParams.get('slide');
  const read = async () => {
    const response = await request.get(url, { headers: AUTH });
    await expect(response).toBeOK();
    return getDeckOp.output.parse(await response.json()).slides;
  };
  const before = await read();
  expect(before[1]).toMatchObject({ id: slideId, content: secondPage.content });
  const bullets = ['只支持原路退回'] as const;
  const notes = '本期不支持跨卡退款';
  const revise = async (content: Record<string, unknown>) => {
    await queueWriterTurn(request, project, [
      { type: 'callTool', name: 'submit_slide', args: { page: 2, content, notes } },
    ]);
    await page.getByRole('textbox', { name: '让 AI 改' }).fill('核对退款渠道');
    await page.getByRole('button', { name: '发送', exact: true }).click();
  };
  await revise({ ...secondPage.content, bullets });
  await expect(page.getByTestId('slide-preview')).toContainText(bullets[0]);
  await expect(page.getByLabel('要点（每行一条）')).toHaveValue(bullets[0]);
  await expect(page.getByLabel('讲稿')).toHaveValue(notes);
  await expect(page.getByTestId('slide-preview')).toContainText(mine);
  await page.getByRole('link', { name: '返回原讨论' }).click();
  await expect(title).toHaveValue(mine);
  await expect(deck.getByLabel('摘要（每行一条）')).toHaveValue(bullets[0]);
  await expect(preview).toContainText(mine);
  await expect(preview).toContainText(bullets[0]);
  const save = deck.getByRole('button', { name: '保存本页' });
  await page.setViewportSize({ width: 1024, height: 700 });
  const settings = await request.get(`${API_BASE}/settings`, { headers: AUTH });
  const theme = (await settings.json())['ui.theme'];
  try {
    for (const value of [ThemeId.Codex, ThemeId.Default]) {
      await patchSettings(request, { 'ui.theme': value });
      await expect(page.locator('html')).toHaveAttribute('data-theme', value);
      await save.focus();
      await expect(save).toBeInViewport({ ratio: 1 });
      await expect(deck.getByText(/本页已更新/)).toBeInViewport();
      await page.screenshot({ path: info.outputPath(`review-${value}.png`), animations: 'disabled', scale: 'css' });
    }
  } finally {
    await patchSettings(request, { 'ui.theme': theme });
  }
  const submitted = page.waitForResponse(
    (r) => r.url() === `${url}/slides/${slideId}` && r.request().method() === 'PATCH',
  );
  await save.press('Enter');
  const response = await submitted;
  expect(response.ok()).toBe(true);
  expect(response.request().postDataJSON()).toEqual({ content: { layout: 'bullets', title: mine } });
  const stored = await read();
  expect(stored[1]).toMatchObject({ id: slideId, content: { layout: 'bullets', title: mine, bullets }, notes });
  expect(stored[0]).toEqual(before[0]);
  await expect(title).toHaveCount(0);

  await deck.getByRole('link', { name: '打开完整 PPT' }).click();
  const field = page.getByLabel('标题', { exact: true });
  await field.fill('本地未保存');
  const changed = await request.patch(`${url}/slides/${slideId}`, {
    headers: AUTH,
    data: { content: { layout: 'bullets', title: '另一处的新标题' } },
  });
  await expect(changed).toBeOK();
  await expect(page.getByText('另一处的新标题', { exact: true })).toBeVisible();
  await field.blur();
  await expect(field).toHaveValue('本地未保存');
  expect((await read())[1]?.content).toEqual({ layout: 'bullets', title: '另一处的新标题', bullets });
  await revise({ layout: 'quote', quote: '原路退回' });
  await expect(page.getByTestId('slide-preview')).toContainText('原路退回');
  await expect(page.getByText(/版式已更改/)).toBeVisible();
  await expect(page.getByText('本地未保存', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '保存本页' })).toHaveCount(0);
  expect((await read())[1]?.content).toEqual({ layout: 'quote', quote: '原路退回' });
  await page.getByRole('button', { name: '放弃本地修改' }).click();
  await expect(page.getByLabel('结论', { exact: true })).toHaveValue('原路退回');
});

test('6A · 小窗口中 AI 更新同一组要点，键盘保存前可以看到最新正文和本地稿', async ({ page, request }, info) => {
  const { project, deck, pages, edit } = await madeDeck(page, request);
  await page.setViewportSize({ width: 1024, height: 700 });
  await pages.last().click();
  await edit.press('Enter');
  const mine = '核对退款范围 R87\n等待渠道签字，未发群';
  const bullets = ['全额退款走原支付渠道', '部分退款仍在联调 T65'];
  await deck.getByLabel('摘要（每行一条）').fill(mine);
  await deck.getByRole('link', { name: '打开完整 PPT' }).click();
  const field = page.getByLabel('要点（每行一条）');
  await expect(field).toHaveValue(mine);
  await queueWriterTurn(request, project, [
    { type: 'callTool', name: 'submit_slide', args: { ...secondPage, content: { ...secondPage.content, bullets } } },
  ]);
  await page.getByRole('textbox', { name: '让 AI 改' }).fill('只把本页要点展开成两条，注明第二条还在联调。');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  const discard = page.getByRole('button', { name: '放弃本地修改' });
  await discard.press('Tab');
  const save = page.getByRole('button', { name: '保存本页' });
  await expect(save).toBeFocused();
  await expect(save).toBeInViewport({ ratio: 1 });
  await expect(field).toHaveValue(mine);
  const notice = page.getByRole('group', { name: '内容' }).getByRole('status');
  await expect(notice).toContainText(bullets.join('\n'));
  await expect(notice).toBeInViewport({ ratio: 1 });
  await expect(field).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: info.outputPath('slide-update.png'), animations: 'disabled' });
  await discard.press('Enter');
  await expect(field).toHaveValue(bullets.join('\n'));
  await expect(save).toHaveCount(0);
});

test('6A · 讲稿更新很长时可用键盘看完原文，保存前始终能看到更新提示', async ({ page, request }, info) => {
  const { deck, pages } = await madeDeck(page, request);
  await pages.last().click();
  await deck.getByRole('link', { name: '打开完整 PPT' }).click();
  await page.setViewportSize({ width: 1024, height: 700 });
  const script = page.getByLabel('讲稿');
  await expect(script).toHaveValue(secondPage.notes);
  const location = new URL(page.url());
  const url = `${API_BASE}/decks/${location.pathname.split('/').at(-1)}/slides/${location.searchParams.get('slide')}`;
  const mine = '保留退款流程说明 N82。';
  await script.fill(mine);
  const notes = Array.from({ length: 48 }, (_, i) => `复核渠道 ${i + 1} 的实际进度`).join('\n');
  const response = await request.patch(url, { headers: AUTH, data: { content: { layout: 'bullets' }, notes } });
  await expect(response).toBeOK();
  const notice = page.getByRole('group', { name: '内容' }).getByRole('status');
  await expect(notice).toContainText(notes);
  await expect(script).toBeFocused();
  const save = page.getByRole('button', { name: '保存本页' });
  const discard = page.getByRole('button', { name: '放弃本地修改' });
  await discard.press('Tab');
  await expect(save).toBeFocused();
  await expect(save).toBeInViewport({ ratio: 1 });
  await expect(notice).toBeInViewport({ ratio: 1 });
  await script.press('Tab');
  await expect(notice.locator(':focus')).toBeVisible();
  await page.keyboard.press('End');
  await expect
    .poll(() =>
      notice.evaluate((el) => {
        const box = document.activeElement;
        return box && el.contains(box) && box.scrollTop > 0 && box.scrollHeight - box.scrollTop <= box.clientHeight + 1;
      }),
    )
    .toBe(true);
  await page.keyboard.press('Tab');
  await expect(discard).toBeFocused();
  await expect(notice).toBeInViewport({ ratio: 1 });
  await expect(script).toHaveValue(mine);
  const settings = await request.get(`${API_BASE}/settings`, { headers: AUTH });
  const theme = (await settings.json())['ui.theme'];
  try {
    await patchSettings(request, { 'ui.theme': ThemeId.Dracula });
    await expect(page.locator('html')).toHaveAttribute('data-theme', ThemeId.Dracula);
    await expect(notice).toBeInViewport({ ratio: 1 });
    await expect(save).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: info.outputPath('slide-script.png'), animations: 'disabled' });
  } finally {
    await patchSettings(request, { 'ui.theme': theme });
  }
  await discard.press('Enter');
  await expect(script).toHaveValue(notes);
});

test('59-02 他页更新不中断输入，完整页的旧保存回执不清分屏下一次编辑', async ({ page, request }) => {
  const { deck, edit, title } = await madeDeck(page, request);
  await deck.getByRole('link', { name: '打开完整 PPT' }).click();
  const field = page.getByLabel('标题', { exact: true });
  await field.fill('第一轮手工保存');
  const location = new URL(page.url());
  const url = `${API_BASE}/decks/${location.pathname.split('/').at(-1)}`;
  const get = async () => getDeckOp.output.parse(await (await request.get(url, { headers: AUTH })).json());
  const [first, second] = (await get()).slides;
  if (!first || !second) throw new Error('Missing slides');
  const other = await request.patch(`${url}/slides/${second.id}`, {
    headers: AUTH,
    data: { content: { layout: 'bullets', title: '第二页已更新' } },
  });
  await expect(other).toBeOK();
  await expect(page.getByRole('button', { name: '第 2 页 第二页已更新' })).toBeVisible();
  await expect(field).toBeFocused();
  await expect(page.getByText(/本页已更新/)).toHaveCount(0);
  const endpoint = `${url}/slides/${first.id}`;
  const held = await holdReply(page, endpoint);
  // 返回原讨论后，历史定位晚于用户在分屏继续输入。
  const history = await holdReply(page, '**/assistant/conversations/*/history');
  const response = page.waitForResponse((r) => r.url() === endpoint && r.request().method() === 'PATCH');
  try {
    await field.blur();
    await held.received;
    expect((await get()).slides[0]?.content).toEqual({ ...firstPage.content, title: '第一轮手工保存' });
    await page.getByRole('link', { name: '返回原讨论' }).click();
    await history.received;
    await expect(title).toHaveValue('第一轮手工保存');
    await title.fill('在分屏继续编辑');
  } finally {
    history.release();
    held.release();
  }
  expect((await response).ok()).toBe(true);
  await expect(page.getByTestId('home-messages').getByRole('region', { name: `PPT：${subject}` })).toBeInViewport();
  await expect(title).toHaveValue('在分屏继续编辑');
  await expect(title).toBeFocused();
  // 手动改回最新值再继续输入，也不应因草稿已清空而关闭编辑器。
  await title.fill('第一轮手工保存');
  await expect(title).toBeFocused();
  await title.fill('确认后的标题');
  await deck.getByRole('button', { name: '保存本页' }).click();
  await expect(title).toHaveCount(0);
  const saved = (await get()).slides;
  expect(saved[0]?.content).toEqual({ ...firstPage.content, title: '确认后的标题' });
  expect(saved[1]?.content).toEqual({ ...secondPage.content, title: '第二页已更新' });
  await edit.press('Enter');
  await expect(title).toHaveValue('确认后的标题');
});

test('59-02 完整页的写入尚未到达时，分屏能改回原值且不会并发覆盖', async ({ page, request }) => {
  const { deck, title } = await madeDeck(page, request);
  await deck.getByRole('link', { name: '打开完整 PPT' }).click();
  const field = page.getByLabel('标题', { exact: true });
  await field.fill('准备落库的标题');
  const url = API_BASE + '/decks/' + new URL(page.url()).pathname.split('/').at(-1);
  const read = async () => getDeckOp.output.parse(await (await request.get(url, { headers: AUTH })).json()).slides[0];
  const first = await read();
  if (!first) throw new Error('Missing slide');
  const endpoint = url + '/slides/' + first.id;
  const started = Promise.withResolvers<void>();
  const unblock = Promise.withResolvers<void>();
  await page.route(
    endpoint,
    async (route) => {
      started.resolve();
      await unblock.promise;
      await route.continue();
    },
    { times: 1 },
  );
  const response = () => page.waitForResponse((r) => r.url() === endpoint && r.request().method() === 'PATCH');
  const firstWrite = response();
  const save = deck.getByRole('button', { name: '保存本页' });
  try {
    await field.blur();
    await started.promise;
    await page.getByRole('link', { name: '返回原讨论' }).click();
    await title.fill('分屏继续修改');
    await expect(save).toBeDisabled();
    await title.fill(subject);
    await expect(title).toBeFocused();
    expect((await read())?.content).toEqual(firstPage.content);
  } finally {
    unblock.resolve();
  }
  expect((await firstWrite).ok()).toBe(true);
  await expect(save).toBeEnabled();
  expect((await read())?.content).toEqual({ ...firstPage.content, title: '准备落库的标题' });
  await expect(title).toHaveValue(subject);
  await expect(title).toBeFocused();
  const correction = response();
  await save.click();
  const saved = await correction;
  expect(saved.ok()).toBe(true);
  expect(saved.request().postDataJSON()).toEqual({ content: { layout: 'cover', title: subject } });
  await expect(title).toHaveCount(0);
  expect((await read())?.content).toEqual(firstPage.content);
});

test('59-02 完整页连续失焦按顺序保存，第二次只写后改的字段', async ({ page, request }) => {
  const { deck } = await madeDeck(page, request);
  await deck.getByRole('link', { name: '打开完整 PPT' }).click();
  const title = page.getByLabel('标题', { exact: true });
  await title.fill('本期说明');
  const url = API_BASE + '/decks/' + new URL(page.url()).pathname.split('/').at(-1);
  const read = async () => getDeckOp.output.parse(await (await request.get(url, { headers: AUTH })).json()).slides[0];
  const first = await read();
  if (!first) throw new Error('Missing slide');
  const endpoint = url + '/slides/' + first.id;
  const held = await holdReply(page, endpoint);
  const edits: unknown[] = [];
  page.on('request', (r) => {
    if (r.method() === 'PATCH' && r.url() === endpoint) edits.push(r.postDataJSON());
  });
  try {
    await title.blur();
    await held.received;
    const script = page.getByLabel('讲稿');
    await script.fill('补充说明退款条件');
    await script.blur();
    expect(edits).toEqual([{ content: { layout: 'cover', title: '本期说明' } }]);
  } finally {
    held.release();
  }
  await expect
    .poll(read)
    .toMatchObject({ content: { ...firstPage.content, title: '本期说明' }, notes: '补充说明退款条件' });
  expect(edits).toEqual([
    { content: { layout: 'cover', title: '本期说明' } },
    { content: { layout: 'cover' }, notes: '补充说明退款条件' },
  ]);
});

test('59-02 离开后旧回执不把第二次失焦的输入写到外部更新之上', async ({ page, request }) => {
  const { deck } = await madeDeck(page, request);
  await deck.getByRole('link', { name: '打开完整 PPT' }).click();
  const title = page.getByLabel('标题', { exact: true });
  await title.fill('已保存的标题');
  const location = new URL(page.url());
  const url = API_BASE + '/decks/' + location.pathname.split('/').at(-1);
  const read = async () => getDeckOp.output.parse(await (await request.get(url, { headers: AUTH })).json()).slides[0];
  const first = await read();
  if (!first) throw new Error('Missing slide');
  const endpoint = url + '/slides/' + first.id;
  const held = await holdReply(page, endpoint);
  const sent = page.waitForResponse((r) => r.url() === endpoint && r.request().method() === 'PATCH');
  const content = { layout: 'cover', title: '外部修改了标题', subtitle: '新补充的内容' };
  try {
    await title.blur();
    await held.received;
    await title.fill('等上一笔写完再保存的标题');
    await title.blur();
    await expect(await request.patch(endpoint, { headers: AUTH, data: { content } })).toBeOK();
    await expect(page.getByLabel('副标题', { exact: true })).toHaveValue(content.subtitle);
    await page.keyboard.press('ControlOrMeta+,');
    await expect(page).toHaveURL(/settings/);
  } finally {
    held.release();
  }
  expect((await sent).ok()).toBe(true);
  await page.goBack();
  await expect(title).toHaveValue('等上一笔写完再保存的标题');
  await expect(page.getByText('外部修改了标题', { exact: true })).toBeVisible();
  expect((await read())?.content).toEqual(content);
});

test('分屏问答直接展示正文和引用，按需查看查询过程，不影响追问草稿', async ({ page, request }) => {
  const project = await createProject(request, null);
  writeFileSync(join(project.repoPath, file), initial);
  await page.goto(`/?assistantProjectId=${project.id}`);
  await page.getByRole('button', { name: '知识问答', exact: true }).click();
  const form = page.getByRole('dialog', { name: '知识问答' });
  await form.getByLabel('向项目提问').fill(inquiry);
  await queueResearchTurn(request, project, [{ type: 'callTool', name: 'submit_answer', args: answer(false) }]);
  await queueAssistantTurn(request, [{ type: 'text', text: '收到退款开关的初始值。' }]);
  await form.getByRole('button', { name: '发送', exact: true }).click();
  const thread = page.getByRole('complementary', { name: '知识问答' });
  const turn = thread.getByTestId('knowledge-turn');
  const details = turn.getByText('查询与执行详情', { exact: true });
  const question = turn.getByText(inquiry, { exact: true });
  const next = thread.getByLabel('向项目提问');
  await expect(turn).toContainText('默认值为 false');
  await expect(turn.getByRole('button', { name: '引用 1' })).toBeVisible();
  await expect(question).toHaveCount(0);
  await next.fill('在哪里开启？');
  await details.click();
  await expect(question).toBeVisible();
  await expect(turn.getByTestId('research-process')).toBeVisible();
  await details.click();
  await expect(question).toHaveCount(0);
  await expect(next).toHaveValue('在哪里开启？');
  await expect(page.getByTestId('home-messages')).toContainText('收到退款开关的初始值。');
});

async function openSecondPage(page: Page, request: APIRequestContext) {
  const { deck, pages, preview } = await madeDeck(page, request);
  await pages.last().click();
  await deck.getByRole('link', { name: '打开完整 PPT' }).click();
  await expect(page.getByTestId('slide-preview')).toContainText('全额退款');
  const target = new URL(page.url());
  const url = `${API_BASE}/decks/${target.pathname.split('/').at(-1)}`;
  const slide = target.searchParams.get('slide');
  if (!slide) throw new Error('Missing slide location');
  return { deck, pages, preview, target, url, slide };
}

for (const back of ['回执前', '回执后']) {
  test(`5A · 完整 PPT 主动删除指定页，刷新先到，${back}返回分屏`, async ({ page, request }) => {
    const { deck, pages, preview, target, url, slide } = await openSecondPage(page, request);
    const held = await holdReply(page, `${url}/slides/${slide}`);
    try {
      await page.getByRole('button', { name: '删除第 2 页' }).click();
      await held.received;
      // 真实删除已广播，等到被删页离开缩略图栏再让响应抵达。
      await expect(page.getByRole('button', { name: '第 2 页 范围' })).toHaveCount(0);
      if (back === '回执前') {
        await page.goBack();
        await expect(pages).toHaveCount(1);
      }
    } finally {
      held.release();
    }
    if (back === '回执后') {
      await expect(page.getByTestId('slide-preview')).toContainText(subject);
      await expect(page.getByTestId('slide-thumb')).toHaveCount(1);
      await page.goBack();
    }
    await expect(preview).toContainText(subject);
    await expect(pages.first()).toHaveAttribute('aria-current', 'page');
    const result = await request.get(url, { headers: AUTH });
    const stored = getDeckOp.output.parse(await result.json()).slides;
    expect(stored).toHaveLength(1);
    expect(stored[0]?.id).not.toBe(slide);
    const full = deck.getByRole('link', { name: '打开完整 PPT' });
    await expect(full).toHaveAttribute('href', `${target.pathname}?slide=${stored[0]?.id}`);
  });
}

test('5A · 完整 PPT 主动删除期间改选第三页，页码改变不打断阅读', async ({ page, request }) => {
  const { deck, pages, preview } = await madeDeck(page, request, true);
  await pages.nth(1).click();
  await deck.getByRole('link', { name: '打开完整 PPT' }).click();
  await expect(page.getByTestId('slide-preview')).toContainText('全额退款');
  const pending = Promise.withResolvers<void>();
  await page.route(
    '**/decks/*/slides/*',
    async (route) => {
      await pending.promise;
      await route.continue();
    },
    { times: 1 },
  );
  const deleting = page.waitForRequest((req) => req.method() === 'DELETE');
  await page.getByRole('button', { name: '删除第 2 页' }).click();
  await deleting;
  await page.getByRole('button', { name: '第 3 页 回访' }).click();
  await expect(page.getByTestId('slide-preview')).toContainText('核对到账');
  const chosen = page.url();
  pending.resolve();
  await expect(page.getByRole('button', { name: '第 2 页 回访' })).toHaveAttribute('aria-current', 'true');
  await expect(page.getByRole('button', { name: '删除第 2 页' })).toBeEnabled();
  await expect(page).toHaveURL(chosen);
  await page.goBack();
  await expect(preview).toContainText('核对到账');
  await expect(pages.nth(1)).toHaveAttribute('aria-current', 'page');
});

async function citeCurrentSlide(page: Page, request: APIRequestContext, keepPanel = false) {
  await page.getByRole('button', { name: '问主助手', exact: true }).click();
  const panel = page.getByRole('complementary', { name: '应用助手' });
  await queueAssistantTurn(request, [{ type: 'text', text: '已标记退款范围。' }]);
  const message = panel.getByLabel('发给助手的消息');
  await message.fill('核对这一页');
  await message.press('Enter');
  await expect(panel).toContainText('已标记退款范围。');
  if (keepPanel) return panel.getByTestId('work-links');
  await panel.getByRole('button', { name: '收起助手' }).click();
  return page.getByTestId('home-messages').getByTestId('work-links');
}

test('5A · 完整 PPT 主动删除后从历史重新指定同一失效页，旧回执不能改选封面', async ({ page, request }) => {
  const { deck, pages, preview, target, url, slide } = await openSecondPage(page, request);
  const refs = await citeCurrentSlide(page, request);
  await page.getByRole('link', { name: '返回原讨论' }).click();
  await refs.getByRole('button', { name: /PPT · 第 2 页/ }).click();
  await expect(page).toHaveURL(target.href);
  const held = await holdReply(page, `${url}/slides/${slide}`);
  const missing = deck.getByRole('alert');
  let refreshed: Promise<unknown>;
  try {
    await page.getByRole('button', { name: '删除第 2 页' }).click();
    await held.received;
    await expect(page.getByRole('button', { name: '第 2 页 范围' })).toHaveCount(0);
    await page.goBack();
    await expect(pages).toHaveCount(1);
    await pages.first().click();
    await expect(preview).toContainText(subject);
    await openBeside(refs);
    await expect(missing).toContainText('这一页已删除');
    await expect(preview).toHaveCount(0);
    refreshed = page.waitForResponse(url);
  } finally {
    held.release();
  }
  await refreshed;
  await expect(missing).toContainText('这一页已删除');
  await expect(preview).toHaveCount(0);
  await expect(deck.getByText('编辑这一页', { exact: true })).toHaveCount(0);
  await expect(deck.getByRole('link', { name: '打开完整 PPT' })).toHaveAttribute(
    'href',
    target.pathname + target.search,
  );
});

test('5A · 完整 PPT 主动删除后用搜索换页，再从助手侧栏重新打开原引用', async ({ page, request }) => {
  const { target, url, slide } = await openSecondPage(page, request);
  const [cover] = getDeckOp.output.parse(await (await request.get(url, { headers: AUTH })).json()).slides;
  if (!cover) throw new Error('Missing cover');
  const title = '退款封面 H763';
  await expect(
    await request.patch(`${url}/slides/${cover.id}`, {
      headers: AUTH,
      data: { content: { layout: 'cover', title } },
    }),
  ).toBeOK();
  const refs = await citeCurrentSlide(page, request, true);
  const held = await holdReply(page, `${url}/slides/${slide}`);
  // 只等待被拦下的删除回执。广播已刷新文稿，命中缓存时不一定再发一次读取请求。
  const deleted = page.waitForResponse(`${url}/slides/${slide}`);
  try {
    await page.getByRole('button', { name: '删除第 2 页' }).click();
    await held.received;
    await expect(page.getByRole('button', { name: '第 2 页 范围' })).toHaveCount(0);
    await page.keyboard.press('ControlOrMeta+k');
    const palette = page.getByRole('dialog', { name: '命令面板' });
    await palette.getByRole('combobox').fill('H763');
    await palette.getByRole('option', { name: /退款封面 H763/ }).click();
    await expect(page.getByTestId('slide-preview')).toContainText(title);
    await refs.getByRole('button', { name: /PPT ·/ }).click();
    await expect(page).toHaveURL(target.href);
    await expect(page.getByRole('main').getByText('正在加载…', { exact: true })).toBeVisible();
  } finally {
    held.release();
  }
  expect((await deleted).ok()).toBe(true);
  await expect(page.getByRole('main').getByRole('alert')).toContainText('这一页已删除');
  await expect(page).toHaveURL(target.href);
  await expect(page.getByTestId('slide-preview')).toHaveCount(0);
});

test('5A · 项目会话里搜索和引用到 PPT 第二页，复用分屏，失效时不改选封面', async ({ page, request }, info) => {
  const { deck, pages, preview, target, url, slide } = await openSecondPage(page, request);
  const renamed = '退款选项 G583';
  await expect(
    await request.patch(`${url}/slides/${slide}`, {
      headers: AUTH,
      data: { content: { layout: 'bullets', title: renamed } },
    }),
  ).toBeOK();
  await expect(page.getByTestId('slide-preview')).toContainText(renamed);
  const refs = await citeCurrentSlide(page, request);
  const back = page.getByRole('link', { name: '返回原讨论' });
  await back.press('Enter');
  await expect(page.getByTestId('home-messages').locator('[data-message-key]:focus')).toContainText(subject);
  await pages.first().click();
  await expect(preview).toContainText(subject);
  await expect(refs.getByRole('button', { name: '更多工作操作' })).toBeVisible();
  await openBeside(refs);
  await expect(preview).toContainText(renamed);
  await expect(page.getByRole('tablist', { name: '工作台标签' }).getByRole('tab')).toHaveCount(1);
  await pages.first().click();
  await refs.getByRole('button', { name: /PPT · 第 2 页/ }).press('Enter');
  await expect(page).toHaveURL(target.href);
  await expect(page.getByTestId('slide-preview')).toContainText(renamed);
  await back.click();
  await expect(preview).toContainText(renamed);
  await pages.first().click();
  await page.keyboard.press('ControlOrMeta+k');
  const palette = page.getByRole('dialog', { name: '命令面板' });
  await palette.getByRole('combobox').fill('G583');
  const hit = palette.getByRole('option', { name: /退款选项 G583/ });
  await expect(hit).toBeVisible();
  await hit.click();
  await expect(page).toHaveURL(target.href);
  await expect(page.getByTestId('slide-preview')).toContainText(renamed);
  await page.goBack();
  await expect(refs).toBeVisible();
  await expect(await request.delete(`${url}/slides/${slide}`, { headers: AUTH })).toBeOK();
  await expect(pages).toHaveCount(1);
  await openBeside(refs);
  await expect(deck.getByRole('alert')).toContainText('这一页已删除');
  await expect(preview).toHaveCount(0);
  await expect(deck.getByText('编辑这一页', { exact: true })).toHaveCount(0);
  await refs.getByRole('button', { name: /PPT ·/ }).click();
  await expect(page).toHaveURL(target.href);
  await expect(page.getByRole('alert')).toContainText('这一页已删除');
  await expect(page.getByLabel('标题', { exact: true })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('deleted-slide.png'), animations: 'disabled' });
  await back.click();
  await expect(refs).toBeVisible();
});

test('5A · Build 会话从同词搜索和历史引用打开原轮次，完整页及分屏都保留指定引用', async ({
  page,
  request,
  ownConversation,
}) => {
  const project = await createProject(request, null);
  writeFileSync(join(project.repoPath, file), initial);
  const opened = await request.post(API_BASE + '/assistant/development/conversations', {
    headers: AUTH,
    data: { projectId: project.id, kind: 'direct', agentId: 'build', permissionMode: 'ask' },
  });
  await expect(opened).toBeOK();
  const { id } = openDevelopmentConversationOp.output.parse(await opened.json());
  ownConversation(id);
  await page.setViewportSize({ width: 1440, height: 770 });
  await page.goto('/?conversation=' + id);
  await page.getByRole('button', { name: '添加资料与上下文', exact: true }).click();
  await page.getByRole('menuitem', { name: '发起协作' }).click();
  await page.getByRole('dialog', { name: '发起协作' }).getByRole('button', { name: '知识问答', exact: true }).click();
  const form = page.getByRole('dialog', { name: '知识问答', exact: true });
  await form.getByLabel('向项目提问').fill('联调项 W582 的默认值？');
  for (const second of [false, true])
    await queueResearchTurn(request, project, [{ type: 'callTool', name: 'submit_answer', args: answer(second) }]);
  await form.getByRole('button', { name: '发送', exact: true }).click();
  const pane = page.getByRole('complementary', { name: '知识问答' });
  const turns = pane.getByTestId('knowledge-turn');
  await expect(turns).toContainText('默认值为 false');
  await pane.getByLabel('向项目提问').fill('联调项 W582 定义位置？');
  await pane.getByLabel('向项目提问').press('Enter');
  await expect(turns.last()).toContainText('开关在 refund.cjs 中定义');
  const firstId = (await turns.first().getAttribute('id'))?.replace('knowledge-answer-', '');
  const secondId = (await turns.last().getAttribute('id'))?.replace('knowledge-answer-', '');
  await page.keyboard.press('ControlOrMeta+k');
  const palette = page.getByRole('dialog', { name: '命令面板' });
  await palette.getByRole('combobox').fill('W582');
  const result = palette.getByRole('option', { name: /W582 定义位置/ });
  await expect(palette.getByRole('option', { name: /W582 的默认值/ }).first()).toBeVisible();
  await expect(result).toBeVisible();
  await result.click();
  await expect(page).toHaveURL(
    (url) => url.pathname.startsWith('/knowledge/') && url.searchParams.get('turn') === secondId,
  );
  await expect(page.getByTestId('knowledge-turn')).toHaveCount(2);
  await expect(page.getByTestId('knowledge-turn').last()).toBeFocused();
  await page.setViewportSize({ width: 1440, height: 1100 });
  await page.keyboard.press('ControlOrMeta+k');
  await palette.getByRole('combobox').fill('W582');
  await palette.getByRole('option', { name: /W582 的默认值.*W582 的默认值/ }).click();
  await expect(page).toHaveURL((url) => url.searchParams.get('turn') === firstId);
  await expect(page.getByTestId('knowledge-turn').first()).toBeFocused();
  await page.getByRole('button', { name: '问主助手', exact: true }).click();
  const side = page.getByRole('complementary', { name: '应用助手' });
  const pin = side.getByRole('button', { name: /移除引用 问答 · 第 1 轮/ });
  await expect(pin).toBeVisible();
  await pin.click();
  await side.getByRole('button', { name: '收起助手' }).click();
  await page.getByTestId('knowledge-turn').first().getByRole('button', { name: '引用 1' }).click();
  await expect(page.getByTestId('citation-lines')).toContainText(initial);
  const cited = new URL(page.url());
  expect(cited.searchParams.get('turn')).toBe(firstId);
  await page.getByRole('button', { name: '问主助手', exact: true }).click();
  const sidebar = page.getByRole('complementary', { name: '应用助手' });
  const message = sidebar.getByLabel('发给助手的消息');
  await message.fill('原文是哪一行？');
  await expect(
    await request.post(API_BASE + '/dev/fake-opencode/scripts', {
      headers: AUTH,
      data: {
        match: { agent: 'aw-development-build', directory: project.repoPath },
        steps: [{ type: 'text', text: '见第一行。' }],
      },
    }),
  ).toBeOK();
  await message.press('Enter');
  await expect(sidebar).toContainText('见第一行。');
  await sidebar.getByRole('button', { name: '收起助手' }).click();
  await page.getByRole('link', { name: '返回原讨论' }).click();
  await turns.last().getByRole('button', { name: '引用 1' }).click();
  await expect(pane.getByTestId('citation-lines')).toBeVisible();
  const links = page.getByTestId('home-messages').getByTestId('work-links');
  await openBeside(links);
  await expect(pane.getByTestId('citation-lines')).toContainText(initial);
  await pane.getByRole('link', { name: '打开完整问答' }).click();
  await expect(page).toHaveURL(cited.href);
  await page.goBack();
  await links.getByRole('button', { name: /问答 · 第 1 轮/ }).click();
  await expect(page).toHaveURL(cited.href);
  await expect(page.getByTestId('citation-lines')).toContainText(initial);
  await page.goto(`${cited.pathname}?turn=${firstId}&cite=42`);
  await expect(page.getByRole('alert')).toContainText('找不到这条引用');
  await expect(page.getByTestId('citation-lines')).toHaveCount(0);
  await page.goto(`${cited.pathname}?turn=missing`);
  await expect(page.getByRole('alert')).toContainText('找不到这轮问答');
  await expect(page.getByTestId('knowledge-turn')).toHaveCount(0);
  await page.getByRole('link', { name: '返回原讨论' }).click();
  await expect(links).toBeVisible();
});

const longBody = '\n\n' + '渠道和默认值需要逐项核查。\n\n'.repeat(42) + '核查结束。';

async function startKnowledge(page: Page, request: APIRequestContext, answers: ReturnType<typeof answer>[]) {
  const project = await createProject(request, null);
  writeFileSync(join(project.repoPath, file), initial);
  await page.setViewportSize({ width: 1440, height: 720 });
  await page.goto(`/?assistantProjectId=${project.id}`);
  await page.getByRole('button', { name: '知识问答', exact: true }).click();
  const form = page.getByRole('dialog', { name: '知识问答' });
  await form.getByLabel('向项目提问').fill(inquiry);
  for (const args of answers)
    await queueResearchTurn(request, project, [{ type: 'callTool', name: 'submit_answer', args }]);
  await queueAssistantTurn(request, [{ type: 'text', text: '已完成核对。' }]);
  await form.getByRole('button', { name: '发送', exact: true }).click();
  return { project, pane: page.getByRole('complementary', { name: '知识问答' }) };
}

async function openLongAnswer(page: Page, request: APIRequestContext, marker: string) {
  const detail = answer(false);
  detail.answer = marker + ' ' + detail.answer;
  const more = answer(true);
  more.answer += longBody;
  const { pane, project } = await startKnowledge(page, request, [detail, more]);
  await expect(pane.getByTestId('knowledge-turn')).toContainText(marker);
  await pane.getByLabel('向项目提问').fill('其他渠道呢？');
  await pane.getByLabel('向项目提问').press('Enter');
  await expect(pane.getByText('核查结束。', { exact: true })).toBeVisible();
  const first = page.getByTestId('knowledge-turn').first();
  const open = async () => {
    await page.keyboard.press('ControlOrMeta+k');
    const panel = page.getByRole('dialog', { name: '命令面板' });
    await panel.getByRole('combobox').fill(marker);
    await panel.getByRole('option', { name: new RegExp(marker) }).click();
    await expect(page).toHaveURL(/\/knowledge\/.+\?turn=/);
    await expect(first).toBeInViewport();
  };
  const scroll = async () => {
    await page.getByText('核查结束。', { exact: true }).scrollIntoViewIfNeeded();
    await expect(first).not.toBeInViewport();
  };
  await open();
  return { open, scroll, first, pane, project };
}

test('5A · 再次打开同一问答轮次时重新定位并引用首轮', async ({ page, request }) => {
  const { open, scroll, first } = await openLongAnswer(page, request, '首轮标记Q833');
  await scroll();
  await open();
  await expect(first).toBeFocused();
  await page.getByRole('button', { name: '问主助手', exact: true }).click();
  await expect(page.getByRole('button', { name: /移除引用 问答 · 第 1 轮/ })).toBeVisible();
});

test('5A · 打开另一窗口追加的新轮次时，旧缓存更新后定位并引用新轮次', async ({ page, request }) => {
  const { project } = await openLongAnswer(page, request, '首轮标记Q835');
  const target = new URL(page.url());
  const id = target.pathname.split('/').at(-1);
  await page.keyboard.press('ControlOrMeta+k');
  const panel = page.getByRole('dialog', { name: '命令面板' });
  await panel.getByRole('combobox').fill('角色');
  await panel.getByRole('combobox').press('Enter');
  await expect(page).toHaveURL('/roles');

  const other = await page.context().newPage();
  await other.goto(target.href);
  const marker = '追问新渠道Q835';
  const input = other.getByLabel('向项目提问');
  await input.fill(marker);
  await queueResearchTurn(request, project, [{ type: 'callTool', name: 'submit_answer', args: answer(true) }]);
  await input.press('Enter');
  const third = other.getByTestId('knowledge-turn').nth(2);
  await expect(third).toContainText('开关在 refund.cjs 中定义');
  const turnId = (await third.getAttribute('id'))?.replace('knowledge-answer-', '');
  await other.close();

  const held = await holdReply(page, API_BASE + '/knowledge/conversations/' + id);
  try {
    await page.keyboard.press('ControlOrMeta+k');
    await panel.getByRole('combobox').fill(marker);
    await panel.getByRole('option', { name: new RegExp(marker) }).click();
    await held.received;
    await expect(page).toHaveURL((url) => url.pathname === target.pathname && url.searchParams.get('turn') === turnId);
    await expect(page.getByText('正在加载…', { exact: true })).toBeVisible();
    await expect(page.getByTestId('knowledge-turn').nth(2)).toHaveCount(0);
    await expect(page.getByRole('alert').filter({ hasText: '找不到这轮问答' })).toHaveCount(0);
  } finally {
    held.release();
  }
  const opened = page.getByTestId('knowledge-turn').nth(2);
  await expect(opened).toBeInViewport();
  await expect(opened).toBeFocused();
  await askAboutCurrentTurn(page, request);
});

async function askAboutCurrentTurn(page: Page, request: APIRequestContext, expectedTurn?: string) {
  const position = new URL(page.url());
  await page.getByRole('button', { name: '问主助手', exact: true }).click();
  const sidebar = page.getByRole('complementary', { name: '应用助手' });
  const input = sidebar.getByLabel('发给助手的消息');
  await input.fill('只讨论这一轮');
  const reply = expectedTurn ? '已核对刚读到的轮次。' : '只核对这一轮。';
  await queueAssistantTurn(request, [{ type: 'text', text: reply }]);
  const sent = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/messages'));
  await input.press('Enter');
  const refs = [
    {
      kind: 'knowledge_conversation',
      id: position.pathname.split('/').at(-1),
      turnId: expectedTurn ?? position.searchParams.get('turn'),
    },
  ];
  expect((await sent).postDataJSON().workRefs).toEqual(refs);
  await expect(sidebar).toContainText(reply);
  await sidebar.getByRole('button', { name: '收起助手' }).click();
  return refs;
}

async function openMiddleTurn(page: Page, request: APIRequestContext, marker: string) {
  const detail = answer(false);
  detail.answer += longBody;
  const { pane } = await startKnowledge(page, request, [detail, answer(true), answer(true)]);
  await page.setViewportSize({ width: 1440, height: 1060 });
  await expect(pane.getByText('核查结束。', { exact: true })).toBeVisible();
  const input = pane.getByLabel('向项目提问');
  const turns = page.getByTestId('knowledge-turn');
  const second = turns.nth(1);
  const third = turns.nth(2);
  for (const [question, turn] of [
    [marker, second],
    ['再核查文档渠道', third],
  ] as const) {
    await input.fill(question);
    await input.press('Enter');
    await expect(turn).toContainText('开关在 refund.cjs 中定义');
  }
  const turnId = (await second.getAttribute('id'))?.replace('knowledge-answer-', '');
  await page.keyboard.press('ControlOrMeta+k');
  const panel = page.getByRole('dialog', { name: '命令面板' });
  await panel.getByRole('combobox').fill(marker);
  await panel.getByRole('option', { name: new RegExp(marker) }).click();
  await expect(page).toHaveURL((url) => url.searchParams.get('turn') === turnId);
  await expect(second).toBeFocused();
  await expect(second).toBeInViewport({ ratio: 0.99 });
  await expect(third).toBeInViewport({ ratio: 0.99 });
  return { pane, second, third, turnId };
}

test('5A · 分屏历史指定倒数第二轮，自动滚到底仍按原轮次打开完整问答', async ({ page, request }) => {
  const { pane, second, third, turnId } = await openMiddleTurn(page, request, '次轮核查Q837');
  await askAboutCurrentTurn(page, request);
  await page.getByRole('link', { name: '返回原讨论' }).click();
  await pane.getByText('默认值为 false', { exact: false }).first().scrollIntoViewIfNeeded();
  await expect(second).not.toBeInViewport();
  await openBeside(page.getByTestId('home-messages').getByTestId('work-links'));
  await expect(second).toBeFocused();
  await expect(second).toBeInViewport({ ratio: 0.99 });
  await expect(third).toBeInViewport({ ratio: 0.99 });
  const full = pane.getByRole('link', { name: '打开完整问答' });
  await full.click();
  await expect(page).toHaveURL((url) => url.searchParams.get('turn') === turnId);
  await expect(second).toBeFocused();
  await page.goBack();
  await expect(pane).toBeVisible();
  await expect(third).toBeInViewport({ ratio: 0.99 });
  await full.click();
  await expect(page).toHaveURL((url) => url.searchParams.get('turn') === turnId);
});

test('5A · 完整问答自动滚到底定位第二轮，手动滚走再到底改为第三轮', async ({ page, request }) => {
  const { second, third } = await openMiddleTurn(page, request, '次轮核查Q838');
  await askAboutCurrentTurn(page, request);
  await second.hover();
  await page.mouse.wheel(0, -4000);
  await expect(second).not.toBeInViewport();
  await page.mouse.wheel(0, 4000);
  await expect(third).toBeInViewport({ ratio: 0.99 });
  const id = await third.getAttribute('id');
  if (!id) throw new Error('第三轮缺少定位标识');
  await askAboutCurrentTurn(page, request, id.replace('knowledge-answer-', ''));
});

async function openLongHistory(page: Page, request: APIRequestContext, marker: string) {
  const { scroll, first, pane } = await openLongAnswer(page, request, marker);
  const refs = await askAboutCurrentTurn(page, request);
  await page.getByRole('link', { name: '返回原讨论' }).click();
  const links = page.getByTestId('home-messages').getByTestId('work-links');
  await openBeside(links);
  await expect(pane).toBeVisible();
  await expect(first).toBeInViewport();
  return { scroll, first, pane, links, refs };
}

test('5A · 分屏手动滚动后普通打开完整问答和返回均保留阅读位置', async ({ page, request }) => {
  const { scroll, first, pane, links } = await openLongHistory(page, request, '首轮标记Q836');
  const last = pane.getByTestId('knowledge-turn').last();
  const turnId = (await last.getAttribute('id'))?.replace('knowledge-answer-', '');
  await scroll();
  await pane.getByRole('link', { name: '打开完整问答' }).click();
  await expect(page).toHaveURL((url) => url.searchParams.get('turn') === turnId);
  await expect(page.getByTestId('knowledge-turn').last()).toBeFocused();
  await page.goBack();
  const end = pane.getByText('核查结束。', { exact: true });
  await expect(end).toBeInViewport();
  await expect(first).not.toBeInViewport();
  await page.getByRole('button', { name: '新标签页', exact: true }).click();
  await expect(pane).not.toBeVisible();
  await page.getByRole('tablist', { name: '工作台标签' }).getByRole('tab', { name: inquiry }).click();
  await expect(end).toBeInViewport();
  await openBeside(links);
  await expect(first).toBeInViewport();
});

test('5A · 历史引用同一问答轮次反复在旁边看，再引用到对话', async ({ page, request }) => {
  const { scroll, first, links, refs } = await openLongHistory(page, request, '首轮标记Q834');
  await scroll();
  await openBeside(links);
  await expect(first).toBeInViewport();
  await links.getByRole('button', { name: '更多工作操作' }).click();
  await links.getByRole('button', { name: '引用到对话' }).click();
  await expect(page.getByRole('button', { name: /移除引用 问答 · 第 1 轮/ })).toBeVisible();
  const main = page.getByLabel('告诉助手，或开始任务', { exact: true });
  await main.fill('继续核查这一轮');
  await queueAssistantTurn(request, [{ type: 'text', text: '继续核查第一轮。' }]);
  const cited = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/messages'));
  await main.press('ControlOrMeta+Enter');
  expect((await cited).postDataJSON().workRefs).toEqual(refs);
  await expect(page.getByTestId('home-messages')).toContainText('继续核查第一轮。');
});

test('5A · 默认高亮的笔记不会被较晚到达的 PPT 结果替换', async ({ page, request }) => {
  const { deck, pages } = await madeDeck(page, request);
  await pages.last().click();
  await deck.getByRole('link', { name: '打开完整 PPT' }).click();
  await expect(page.getByTestId('slide-preview')).toContainText('全额退款');
  const target = new URL(page.url());
  const id = target.pathname.split('/').at(-1);
  const slide = target.searchParams.get('slide');
  await expect(
    await request.patch(`${API_BASE}/decks/${id}/slides/${slide}`, {
      headers: AUTH,
      data: { content: { layout: 'bullets', title: '对账页 H826' } },
    }),
  ).toBeOK();
  const created = await request.post(`${API_BASE}/workbench/notes/save`, {
    headers: AUTH,
    data: { title: '核对记录 H826', content: '核对标记 H826' },
  });
  await expect(created).toBeOK();
  const note = workbenchNoteSchema.parse(await created.json());
  try {
    const held = await holdReply(page, `${API_BASE}/search?*`);
    const panel = page.getByRole('dialog', { name: '命令面板' });
    const hit = panel.getByRole('option', { name: /核对记录 H826/ });
    try {
      await page.keyboard.press('ControlOrMeta+k');
      await panel.getByRole('combobox').fill('H826');
      await expect(hit).toHaveAttribute('aria-selected', 'true');
      await held.received;
    } finally {
      held.release();
    }
    await expect(panel.getByRole('option', { name: /对账页 H826/ })).toBeVisible();
    await page.keyboard.press('Enter');
    await expect(page.getByPlaceholder('写下排查记录')).toHaveValue('核对标记 H826');
  } finally {
    await request.delete(`${API_BASE}/workbench/notes/${note.id}`, { headers: AUTH });
  }
});
