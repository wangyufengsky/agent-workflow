import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { inflateRawSync } from 'node:zlib';
import { ErrorCode } from '@aw/shared';
import { expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH, E2E_TOKEN } from './env.ts';
import {
  appTool,
  box,
  createProject,
  type FakeStep,
  MIN_WINDOW,
  newConversation,
  patchSettings,
  queueAssistantTurn,
  queueWriterTurn,
} from './helpers.ts';

// J20 (23 §13): from a project to a PPT — the outline written, edited and confirmed, the pages made one by one, a page
// edited by hand, revised by the AI and restored, another theme, the PowerPoint export, the show and the print view.
// The writer's turns are played by FakeOpencode in the project repository.

const tool = (name: string, args: Record<string, unknown>): FakeStep => ({ type: 'callTool', name, args });
const slide = (page: number, content: Record<string, unknown>, notes = ''): FakeStep =>
  tool('submit_slide', { page, content, notes });

/** Entries of an OOXML zip, inflated, so the test checks what PowerPoint will actually read. */
function unzipEntries(bytes: Buffer): Map<string, Buffer> {
  const directoryEnd = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (directoryEnd < 0) throw new Error('Missing ZIP directory');
  const count = bytes.readUInt16LE(directoryEnd + 10);
  let position = bytes.readUInt32LE(directoryEnd + 16);
  const entries = new Map<string, Buffer>();
  for (let i = 0; i < count; i += 1) {
    if (bytes.readUInt32LE(position) !== 0x02014b50) throw new Error('Invalid ZIP directory entry');
    const method = bytes.readUInt16LE(position + 10);
    const compressed = bytes.readUInt32LE(position + 20);
    const nameLength = bytes.readUInt16LE(position + 28);
    const extraLength = bytes.readUInt16LE(position + 30);
    const commentLength = bytes.readUInt16LE(position + 32);
    const local = bytes.readUInt32LE(position + 42);
    const name = bytes.toString('utf8', position + 46, position + 46 + nameLength);
    const localNameLength = bytes.readUInt16LE(local + 26);
    const localExtraLength = bytes.readUInt16LE(local + 28);
    const payload = bytes.subarray(
      local + 30 + localNameLength + localExtraLength,
      local + 30 + localNameLength + localExtraLength + compressed,
    );
    if (method === 0) entries.set(name, payload);
    else if (method === 8) entries.set(name, inflateRawSync(payload));
    else throw new Error(`Unexpected ZIP compression method ${method}`);
    position += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

test.beforeEach(({ request }) => patchSettings(request, { 'ui.theme': 'codex' }));

test('J20 项目 → 大纲（改、删、加）→ 逐页制作 → 手改 → 让 AI 改 → 恢复上一版 → 换风格 → 导出 PowerPoint → 放映 → 让助手导出', async ({
  page,
  request,
}) => {
  const project = await createProject(request, null);
  await queueWriterTurn(request, project, [
    { type: 'tool', tool: 'read', input: { filePath: `${project.repoPath}/package.json` } },
    tool('submit_outline', {
      title: '订单服务退款改造',
      understanding: { audience: '团队同事', duration: '约 10 分钟', assumptions: ['听众了解订单服务'] },
      slides: [
        { layout: 'cover', title: '订单服务退款改造', points: ['本周进展'] },
        { layout: 'bullets', title: '为什么要改', points: ['列表接口超时'] },
        { layout: 'quote', title: '结论', points: ['可以上线'] },
      ],
    }),
  ]);

  await page.goto(`/projects/${project.id}`);
  await page.getByRole('link', { name: '做成 PPT' }).click();
  await expect(page.getByRole('heading', { name: '做一份 PPT' })).toBeVisible();
  await expect(page.getByLabel('项目代码')).toHaveValue(project.id);
  const themePicker = page.getByRole('radiogroup', { name: '风格' });
  const themeChoices = themePicker.getByRole('radio');
  await expect(themeChoices).toHaveCount(6);
  await expect(themeChoices.first()).toBeChecked();
  await expect(themePicker).toContainText('浦发银行');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'codex');
  await page.getByLabel('这份 PPT 讲什么').fill('向团队汇报退款改造');
  await page.getByRole('button', { name: '文字或文件' }).click();
  await page.getByLabel('添加文字').fill('退款列表超过 10 万条时接口要 8 秒。\n改成分页后 200 毫秒。');
  await page.getByRole('button', { name: '添加', exact: true }).click();
  await expect(page.getByRole('list', { name: '资料' })).toContainText('退款列表超过 10 万条时接口要 8 秒。');
  await page.getByLabel('指定').check();
  await page.getByRole('spinbutton', { name: '页数' }).fill('3');
  await page.getByRole('button', { name: /^生成大纲/ }).click();

  // The outline, with what the AI understood.
  await expect(page).toHaveURL(/\/ppt\/[0-9a-f-]+$/);
  const deckId = new URL(page.url()).pathname.split('/')[2];
  const storedOutline = await (await request.get(`${API_BASE}/decks/${deckId}`, { headers: AUTH })).json();
  expect(storedOutline.theme).toBe('spdb_bank');
  await expect(page.getByRole('region', { name: 'AI 的理解' })).toContainText('团队同事 · 约 10 分钟');
  await expect(page.getByRole('heading', { name: '订单服务退款改造' })).toBeVisible();
  const pages = page.getByTestId('outline-page');
  await expect(pages).toHaveCount(3);
  // The layout picker keeps to its width; a page's title and points get the rest of the row, down to the smallest window.
  const initial = page.viewportSize() ?? MIN_WINDOW;
  for (const size of [initial, MIN_WINDOW]) {
    await page.setViewportSize(size);
    // 与下方预览一致，等窄窗侧栏切换完成后才测量。
    if (size === MIN_WINDOW) await expect(page.getByRole('button', { name: '打开侧栏', exact: true })).toBeVisible();
    expect((await box(page.getByLabel('第 2 页 标题'))).width).toBeGreaterThan(400);
    expect((await box(page.getByLabel('第 2 页 要点（每行一条）'))).width).toBeGreaterThan(400);
  }
  await page.setViewportSize(initial);
  await page.getByLabel('第 2 页 标题').fill('接口为什么慢');
  await page.getByLabel('第 2 页 要点（每行一条）').fill('超过 10 万条时 8 秒\n导出只能半夜跑');
  await page.getByRole('button', { name: '删除第 3 页' }).click();
  await expect(pages).toHaveCount(2);
  await page.getByRole('button', { name: '加一页' }).click();
  await page.getByLabel('第 3 页 版式').selectOption('stats');
  await page.getByLabel('第 3 页 标题').fill('改完以后');

  // Made page by page from the edited outline.
  await queueWriterTurn(request, project, [
    slide(1, { layout: 'cover', title: '订单服务退款改造', subtitle: '本周进展' }),
    slide(
      2,
      { layout: 'bullets', title: '接口为什么慢', bullets: ['超过 10 万条时 **8 秒**', '导出只能半夜跑'] },
      '先讲现象',
    ),
    slide(3, { layout: 'stats', title: '改完以后', stats: [{ value: '200 ms', label: '列表接口' }] }),
  ]);
  await page.getByRole('button', { name: '确认大纲，开始制作' }).click();
  await expect(page.getByTestId('slide-thumb')).toHaveCount(3);
  // A thumbnail stays inside its button, so the selected page's outline is whole (2 px border).
  for (const thumb of await page.getByTestId('slide-thumb').all()) {
    const button = await box(thumb);
    expect((await box(thumb.getByTestId('slide-canvas'))).right).toBeLessThanOrEqual(button.right - 2);
  }
  const preview = page.getByTestId('slide-preview');
  await expect(preview).toContainText('订单服务退款改造');
  await expect(page.getByRole('button', { name: '导出 PowerPoint' })).toBeEnabled();
  const canvasTheme = preview.getByTestId('slide-canvas');
  await expect(canvasTheme).toHaveAttribute('data-deck-theme', 'spdb_bank');
  await expect
    .poll(() => canvasTheme.evaluate((el) => getComputedStyle(el).backgroundColor))
    .toBe('rgb(255, 255, 255)');
  const coverArt = preview.locator('img[data-spdb-asset="cover"]');
  await expect(coverArt).toBeVisible();
  await expect.poll(() => coverArt.evaluate((img) => (img as HTMLImageElement).naturalWidth)).toBe(1280);

  // A page edited by hand: the preview follows.
  await page.getByRole('button', { name: '第 2 页 接口为什么慢' }).click();
  await expect(preview.locator('img[data-spdb-asset="footer"]')).toBeVisible();
  await expect(preview).toContainText('超过 10 万条时 8 秒');
  const bullets = page.getByLabel('要点（每行一条）');
  await bullets.fill('超过 10 万条时 **8 秒**\n导出只能半夜跑');
  // Typed key by key, as people do: Enter starts a new point and spaces stay while editing.
  await bullets.press('Enter');
  await bullets.pressSequentially('客服 经常收到投诉');
  await expect(bullets).toHaveValue('超过 10 万条时 **8 秒**\n导出只能半夜跑\n客服 经常收到投诉');
  await page.getByLabel('讲稿').click();
  await expect(preview).toContainText('客服 经常收到投诉');

  // In the smallest window the page is still big enough to proofread, and stays in view while its notes are edited.
  await page.setViewportSize(MIN_WINDOW);
  // 等应用壳响应断点并收起侧栏，再测量留给正文的宽度。
  await expect(page.getByRole('button', { name: '打开侧栏', exact: true })).toBeVisible();
  expect((await box(preview)).width).toBeGreaterThan(420);
  await page.getByLabel('讲稿').scrollIntoViewIfNeeded();
  const shown = await preview.boundingBox();
  expect(shown?.y ?? -1).toBeGreaterThanOrEqual(0);
  expect((shown?.y ?? 0) + (shown?.height ?? 0)).toBeLessThanOrEqual(MIN_WINDOW.height);
  await page.setViewportSize(initial);

  // The AI revises it; the version before can be restored.
  await queueWriterTurn(request, project, [
    slide(2, { layout: 'bullets', title: '接口为什么慢', bullets: ['10 万条以上要 8 秒'] }),
  ]);
  await page.getByRole('textbox', { name: '让 AI 改' }).fill('精简到一条');
  await page.getByRole('button', { name: '发送' }).click();
  await expect(preview).toContainText('10 万条以上要 8 秒');
  await expect(preview).not.toContainText('客服 经常收到投诉');
  await page.getByRole('button', { name: '恢复上一版' }).click();
  await expect(preview).toContainText('客服 经常收到投诉');

  // The default bank template exports first: brand artwork lives in the masters, text stays native and notes remain.
  const spdbDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: '导出 PowerPoint' }).click();
  const spdbFile = await spdbDownload;
  expect(spdbFile.suggestedFilename()).toBe('订单服务退款改造.pptx');
  const spdbEntries = unzipEntries(readFileSync(await spdbFile.path()));
  const spdbSlideXml = [...spdbEntries]
    .filter(([name]) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
    .map(([, bytes]) => bytes.toString('utf8'))
    .join('\n');
  expect(spdbSlideXml).toContain('订单服务退款改造');
  expect(spdbSlideXml).toContain('客服 经常收到投诉');
  expect(spdbSlideXml).not.toContain('<p:pic>');
  expect([...spdbEntries.keys()].filter((name) => /^ppt\/media\/image-\d+-\d+\.png$/.test(name))).toHaveLength(4);
  const spdbNotesXml = [...spdbEntries]
    .filter(([name]) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(name))
    .map(([, bytes]) => bytes.toString('utf8'))
    .join('\n');
  expect(spdbNotesXml).toContain('先讲现象');

  // Another theme: shown at once, nothing is made again; the chosen theme survives a reload.
  await page.getByLabel('风格').selectOption('default');
  await expect
    .poll(() => preview.getByTestId('slide-canvas').evaluate((el) => getComputedStyle(el).backgroundColor))
    .toBe('rgb(14, 15, 18)');
  await expect(preview.locator('img[data-spdb-asset]')).toHaveCount(0);
  await page.reload();
  await expect(page.getByLabel('风格')).toHaveValue('default');
  await expect(preview.getByTestId('slide-canvas')).toHaveAttribute('data-deck-theme', 'default');
  await expect(preview.locator('img[data-spdb-asset]')).toHaveCount(0);
  await page.getByRole('button', { name: '第 2 页 接口为什么慢' }).click();
  await expect(preview).toContainText('客服 经常收到投诉');

  // PowerPoint in another theme: one slide per page, with notes and no bank artwork.
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: '导出 PowerPoint' }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe('订单服务退款改造.pptx');
  const entries = unzipEntries(readFileSync(await file.path()));
  expect([...entries.keys()].filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))).toHaveLength(3);
  expect(
    [...entries.keys()].filter((name) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(name)).length,
  ).toBeGreaterThan(0);
  expect([...entries.keys()].filter((name) => /^ppt\/media\/.+/.test(name))).toHaveLength(0);

  // Back to the bank template for the show and the print view.
  await page.getByLabel('风格').selectOption('spdb_bank');
  await expect
    .poll(() => preview.getByTestId('slide-canvas').evaluate((el) => getComputedStyle(el).backgroundColor))
    .toBe('rgb(255, 255, 255)');
  await expect(preview.locator('img[data-spdb-asset="footer"]')).toBeVisible();

  // The show: arrows page through, Esc goes back to the page shown.
  await page.getByRole('button', { name: '放映' }).click();
  const show = page.getByTestId('ppt-play');
  await expect(show).toContainText('1 / 3');
  await page.keyboard.press('ArrowRight');
  await expect(show).toContainText('2 / 3');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('slide-preview')).toContainText('客服 经常收到投诉');

  // The print view the desktop app prints to PDF: every page once, with its decoded brand artwork.
  await page.goto(`/ppt/${deckId}/print`);
  const print = page.getByTestId('ppt-print');
  await expect(print.getByTestId('slide-canvas')).toHaveCount(3);
  const printImages = print.locator('img[data-spdb-asset]');
  await expect(printImages).toHaveCount(3);
  await expect
    .poll(() => printImages.evaluateAll((images) => images.map((image) => (image as HTMLImageElement).naturalWidth)))
    .toEqual([1280, 1280, 1280]);

  // The list shows it with its first page.
  await page.goto('/ppt');
  await expect(page.getByTestId('deck-card').filter({ hasText: '订单服务退款改造' })).toContainText('3 页');

  // Opened and left within the app, its page stays cached; changed meanwhile, that cache is out of date and the
  // export reads the PPT as stored.
  await page.getByTestId('deck-card').filter({ hasText: '订单服务退款改造' }).click();
  await expect(page.getByTestId('slide-preview')).toBeVisible();
  await page.getByRole('link', { name: '← PPT' }).click();
  await expect(page).toHaveURL(/\/ppt$/);
  const stored = await (await request.get(`${API_BASE}/decks/${deckId}`, { headers: AUTH })).json();
  expect(stored.theme).toBe('spdb_bank');
  const [cover] = stored.slides;
  const changed = await request.put(`${API_BASE}/decks/${deckId}/slides/${cover.id}`, {
    headers: AUTH,
    data: { content: { ...cover.content, title: '助手导出前改的封面' }, notes: cover.notes },
  });
  expect(changed.ok()).toBe(true);

  // Asked to, the assistant exports it the way the button does (28 §4): the PPT opens and the file is saved.
  await queueAssistantTurn(request, [
    appTool('export_deck', { deckId, format: 'pptx' }),
    { type: 'text', text: '正在导出，请选择保存位置。' },
  ]);
  await page.keyboard.press('ControlOrMeta+j');
  const panel = page.getByRole('complementary', { name: '应用助手' });
  await newConversation(panel);
  const exported = page.waitForEvent('download');
  await panel.getByLabel('发给助手的消息').fill('把这份 PPT 导出成 PowerPoint');
  await panel.getByLabel('发给助手的消息').press('ControlOrMeta+Enter');
  const assistantFile = await exported;
  expect(assistantFile.suggestedFilename()).toBe('订单服务退款改造.pptx');
  const assistantEntries = unzipEntries(readFileSync(await assistantFile.path()));
  const assistantSlideXml = [...assistantEntries]
    .filter(([name]) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
    .map(([, bytes]) => bytes.toString('utf8'))
    .join('\n');
  expect(assistantSlideXml).toContain('助手导出前改的封面');
  expect([...assistantEntries.keys()].filter((name) => /^ppt\/media\/.+\.png$/.test(name))).toHaveLength(4);
  await expect(page).toHaveURL(new RegExp(`/ppt/${deckId}$`));

  // A new deck still starts from the bank template, even under another app theme.
  await page.goto('/ppt/new');
  await expect(page.getByRole('heading', { name: '做一份 PPT' })).toBeVisible();
  const nextThemeChoices = page.getByRole('radiogroup', { name: '风格' }).getByRole('radio');
  await expect(nextThemeChoices).toHaveCount(6);
  await expect(nextThemeChoices.first()).toBeChecked();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'codex');

  // If a brand image cannot be decoded, the print view reports failure instead of allowing a partial PDF.
  await page.addInitScript((apiToken) => {
    const probe = window as unknown as {
      aw: {
        apiToken: string;
        browser: { onShortcut: () => () => void };
        companion: { surface: null };
        printSettled: (result: unknown) => void;
        setLaunchPreferences: () => void;
      };
      __printSettled?: unknown;
    };
    probe.aw = {
      apiToken,
      browser: { onShortcut: () => () => undefined },
      companion: { surface: null },
      printSettled: (result) => {
        probe.__printSettled = result;
      },
      setLaunchPreferences: () => undefined,
    };
    HTMLImageElement.prototype.decode = () => Promise.reject(new Error('forced image decode failure'));
  }, E2E_TOKEN);
  await page.goto(`/ppt/${deckId}/print`);
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __printSettled?: unknown }).__printSettled))
    .toEqual({
      ok: false,
      error: { code: ErrorCode.InternalError, message: 'forced image decode failure' },
    });
});

test('J32 网页资料：输入地址添加网页 → 生成大纲，网页正文按网站规则只读读取一次并保存（29 §2.8）', async ({
  page,
  request,
}) => {
  const site = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<title>上线手册</title><h1>上线手册</h1><p>${req.url === '/runbook' ? '先灰度一成，再全量。' : ''}</p>`);
  });
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
  const address = site.address();
  if (address === null || typeof address === 'string') throw new Error('Expected a TCP address');
  const url = `http://127.0.0.1:${address.port}/runbook`;
  try {
    await patchSettings(request, { 'browser.sites': [{ pattern: '*', access: 'read' }] });
    const project = await createProject(request, null);
    await queueWriterTurn(request, project, [
      tool('submit_outline', {
        title: '上线手册',
        understanding: { audience: '值班同事', duration: '约 5 分钟', assumptions: [] },
        slides: [{ layout: 'cover', title: '上线手册', points: ['先灰度'] }],
      }),
    ]);

    await page.goto(`/projects/${project.id}`);
    await page.getByRole('link', { name: '做成 PPT' }).click();
    await expect(page.getByLabel('项目代码')).toHaveValue(project.id);
    await page.getByLabel('这份 PPT 讲什么').fill('给值班同事讲上线步骤');
    await page.getByRole('button', { name: '网页', exact: true }).click();
    await page.getByLabel('网页地址').fill(url);
    await page.getByLabel('网页地址').press('Enter');
    const materials = page.getByRole('list', { name: '资料' });
    await expect(materials).toContainText(url);
    await expect(materials).toContainText('网页');
    await page.getByRole('button', { name: /^生成大纲/ }).click();

    await expect(page).toHaveURL(/\/ppt\/[0-9a-f-]+$/);
    await expect(page.getByRole('heading', { name: '上线手册' })).toBeVisible();
    const id = new URL(page.url()).pathname.split('/').at(-1);
    const deck = await (await request.get(`${API_BASE}/decks/${id}`, { headers: AUTH })).json();
    expect(deck.materials).toMatchObject([{ kind: 'web', refId: url, title: '上线手册' }]);
  } finally {
    site.close();
  }
});
