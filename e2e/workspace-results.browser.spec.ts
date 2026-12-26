import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getDeckOp, ThemeId } from '@aw/shared';
import { type APIRequestContext, expect, type Page } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import {
  answer,
  file,
  firstPage,
  holdReply,
  initial,
  inquiry,
  outline,
  secondPage,
  subject,
} from './collaboration-samples.ts';
import { API_BASE, AUTH } from './env.ts';
import { createProject, patchSettings, queueAssistantTurn, queueResearchTurn, queueWriterTurn } from './helpers.ts';

async function madeDeck(page: Page, request: APIRequestContext) {
  const project = await createProject(request, null);
  await page.setViewportSize({ width: 1500, height: 900 });
  await page.goto(`/?assistantProjectId=${project.id}`);
  await page.getByRole('button', { name: 'PPT', exact: true }).click();
  const form = page.getByRole('dialog', { name: '制作 PPT' });
  await form.getByLabel('这份 PPT 讲什么').fill(subject);
  await queueWriterTurn(request, project, [{ type: 'callTool', name: 'submit_outline', args: outline }]);
  await form.getByRole('button', { name: '生成大纲' }).click();
  const deck = page.getByRole('complementary', { name: 'PPT' });
  const preview = deck.getByTestId('slide-canvas');
  const pages = deck.getByLabel('按大纲跳转').getByRole('button');
  const edit = deck.getByText('编辑这一页', { exact: true });
  const title = deck.getByLabel('标题', { exact: true });
  await expect(deck.getByText('大纲待确认')).toBeVisible();
  await expect(pages).toHaveCount(2);
  await expect(preview).toHaveCount(0);
  await expect(edit).toHaveCount(0);
  await queueWriterTurn(
    request,
    project,
    [firstPage, secondPage].map((args) => ({ type: 'callTool', name: 'submit_slide', args })),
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
  const response = page.waitForResponse((r) => r.url() === endpoint && r.request().method() === 'PATCH');
  try {
    await field.blur();
    await held.received;
    expect((await get()).slides[0]?.content).toEqual({ ...firstPage.content, title: '第一轮手工保存' });
    await page.getByRole('link', { name: '返回原讨论' }).click();
    await expect(title).toHaveValue('第一轮手工保存');
    await title.fill('在分屏继续编辑');
  } finally {
    held.release();
  }
  expect((await response).ok()).toBe(true);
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
