import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { crc32 } from 'node:zlib';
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
import { unzipEntries } from './ppt-zip.ts';

// J20 (23 §13): from a project to a PPT — the outline written, edited and confirmed, the pages made one by one, a page
// edited by hand, revised by the AI and restored, another theme, the PowerPoint export, the show and the print view.
// The writer's turns are played by FakeOpencode in the project repository.

const tool = (name: string, args: Record<string, unknown>): FakeStep => ({ type: 'callTool', name, args });
const slide = (page: number, content: Record<string, unknown>, notes = ''): FakeStep =>
  tool('submit_slide', { page, content, notes });

/** A stored (uncompressed) ZIP with the minimal parts the backend imports as a custom PPTX template. */
function templatePptx(): Buffer {
  const background =
    'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAARSURBVBhXYxDRCPgPwgwwBgAxzAYtTNY4swAAAABJRU5ErkJggg==';
  const foreground =
    '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAACAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDyqiiivij+6z//2Q==';
  const entries: Array<[string, string | Buffer]> = [
    [
      '[Content_Types].xml',
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Default Extension="png" ContentType="image/png"/>' +
        '<Default Extension="jpeg" ContentType="image/jpeg"/>' +
        '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>' +
        '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>' +
        '<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>' +
        '</Types>',
    ],
    [
      '_rels/.rels',
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>' +
        '</Relationships>',
    ],
    [
      'ppt/presentation.xml',
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
        'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
        '<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>' +
        '<p:sldSz cx="12192000" cy="6858000"/>' +
        '</p:presentation>',
    ],
    [
      'ppt/_rels/presentation.xml.rels',
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>' +
        '</Relationships>',
    ],
    [
      'ppt/theme/theme1.xml',
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="E2E Template">' +
        '<a:themeElements><a:clrScheme name="E2E Template">' +
        '<a:dk1><a:sysClr val="windowText" lastClr="202020"/></a:dk1>' +
        '<a:lt1><a:srgbClr val="F7F1E3"/></a:lt1>' +
        '<a:dk2><a:srgbClr val="23343B"/></a:dk2>' +
        '<a:lt2><a:srgbClr val="FFFFFF"/></a:lt2>' +
        '<a:accent1><a:srgbClr val="9C3D18"/></a:accent1>' +
        '</a:clrScheme><a:fontScheme name="E2E Template">' +
        '<a:majorFont><a:latin typeface="Aptos"/><a:ea typeface="SimSun"/></a:majorFont>' +
        '<a:minorFont><a:latin typeface="Aptos"/><a:ea typeface="SimSun"/></a:minorFont>' +
        '</a:fontScheme></a:themeElements></a:theme>',
    ],
    [
      'ppt/slideMasters/slideMaster1.xml',
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
        'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
        '<p:cSld name="E2E Template Master">' +
        '<p:bg><p:bgPr><a:blipFill><a:blip r:embed="rId2"/><a:stretch><a:fillRect/></a:stretch></a:blipFill></p:bgPr></p:bg>' +
        '<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
        '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>' +
        '<p:pic><p:nvPicPr><p:cNvPr id="2" name="Foreground"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>' +
        '<p:blipFill><a:blip r:embed="rId3"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>' +
        '<p:spPr><a:xfrm><a:off x="838200" y="457200"/><a:ext cx="1524000" cy="762000"/></a:xfrm>' +
        '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>' +
        '</p:spTree></p:cSld></p:sldMaster>',
    ],
    [
      'ppt/slideMasters/_rels/slideMaster1.xml.rels',
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>' +
        '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/>' +
        '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image2.jpeg"/>' +
        '</Relationships>',
    ],
    ['ppt/media/image1.png', Buffer.from(background, 'base64')],
    ['ppt/media/image2.jpeg', Buffer.from(foreground, 'base64')],
  ];
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const fileName = Buffer.from(name, 'utf8');
    const data = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
    const checksum = crc32(data) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x0021, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(fileName.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, fileName, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x0021, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(fileName.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, fileName);
    offset += local.length + fileName.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, directory, end]);
}

const rgbOf = (hex: string): string => {
  const value = Number.parseInt(hex.slice(1), 16);
  return `rgb(${(value >> 16) & 0xff}, ${(value >> 8) & 0xff}, ${value & 0xff})`;
};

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
  await page.getByLabel('风格').selectOption('theme:default');
  await expect
    .poll(() => preview.getByTestId('slide-canvas').evaluate((el) => getComputedStyle(el).backgroundColor))
    .toBe('rgb(14, 15, 18)');
  await expect(preview.locator('img[data-spdb-asset]')).toHaveCount(0);
  await page.reload();
  await expect(page.getByLabel('风格')).toHaveValue('theme:default');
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
  await page.getByLabel('风格').selectOption('theme:spdb_bank');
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

// J20b (23 §13, D240): a saved PPTX becomes a reusable custom template. Its palette, font and master pictures show in
// the new-PP builder, survive creation and reload, switch cleanly with built-in themes, export as native PPTX layers,
// print from the same snapshot, and remain on the deck after the catalog entry is deleted.
test('J20b 上传已有 PPTX 生成自定义模板 → 自动选中 → 新建与切换 → 导出、打印 → 删除后保留文稿快照', async ({
  page,
  request,
}) => {
  test.setTimeout(60_000);
  const templateName = `客户模板 E2E ${randomUUID().slice(0, 8)}`;
  type TemplateListItem = {
    id: string;
    name: string;
    fontFamily: string | null;
    palette: Record<string, string>;
    decorations: Array<{
      dataUrl: string;
      x: number;
      y: number;
      w: number;
      h: number;
      layer: string;
    }>;
  };
  const listTemplates = async (): Promise<TemplateListItem[]> => {
    const response = await request.get(`${API_BASE}/deck-templates`, { headers: AUTH });
    expect(response.ok()).toBe(true);
    return ((await response.json()) as { items: TemplateListItem[] }).items;
  };
  const existing = await listTemplates();
  const beforeIds = new Set(existing.map((template) => template.id));
  const project = await createProject(request, null);

  try {
    await page.goto(`/ppt/new?projectId=${project.id}`);
    await expect(page.getByRole('heading', { name: '做一份 PPT' })).toBeVisible();
    const picker = page.getByRole('radiogroup', { name: '风格' });
    const upload = page.getByLabel('添加已有 PPT 生成模板');
    await expect(picker.getByRole('radio')).toHaveCount(6);
    await expect(picker.getByRole('radio').first()).toBeChecked();

    // An invalid upload reports the template error and leaves both the picker and catalog untouched.
    await upload.setInputFiles({
      name: '损坏的模板.pptx',
      mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      buffer: Buffer.from('not a PowerPoint package'),
    });
    await expect(page.getByRole('alert').filter({ hasText: '无法生成模板' })).toBeVisible();
    await expect(picker.getByRole('radio')).toHaveCount(6);
    expect((await listTemplates()).map((template) => template.id).sort()).toEqual([...beforeIds].sort());

    // A valid 16:9 PPTX supplies a system theme colour, a CJK font and two master pictures.
    const sourcePptx = templatePptx();
    await upload.setInputFiles({
      name: `${templateName}.pptx`,
      mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      buffer: sourcePptx,
    });
    await expect(picker.getByRole('radio')).toHaveCount(7);
    const customRadio = picker.getByRole('radio').last();
    await expect(customRadio).toBeChecked();
    const created = (await listTemplates()).find((template) => template.name === templateName);
    if (created === undefined) throw new Error('Expected the uploaded template in the catalog');
    expect(created.fontFamily).toBe('SimSun');
    expect(created.decorations).toMatchObject([
      { layer: 'background', x: 0, y: 0, w: 1280, h: 720 },
      { layer: 'foreground', x: 88, y: 48, w: 160, h: 80 },
    ]);
    expect(created.decorations[0]?.dataUrl).toMatch(/^data:image\/png;base64,/);
    expect(created.decorations[1]?.dataUrl).toMatch(/^data:image\/jpeg;base64,/);

    const customCard = customRadio.locator('..');
    await expect(customCard).toContainText(templateName);
    const templateCanvas = customCard.getByTestId('slide-canvas');
    await expect(templateCanvas).toHaveAttribute('data-deck-template', created.id);
    await expect(templateCanvas).toHaveAttribute('data-deck-theme', 'default');
    await expect(customCard.locator('img[data-deck-asset="background"]')).toHaveCount(1);
    await expect(customCard.locator('img[data-deck-asset="foreground"]')).toHaveCount(1);
    await expect
      .poll(() => templateCanvas.evaluate((el) => getComputedStyle(el).backgroundColor))
      .toBe(rgbOf(created.palette.bg ?? ''));
    await expect.poll(() => templateCanvas.evaluate((el) => getComputedStyle(el).fontFamily)).toContain('SimSun');

    // Create a deck from the auto-selected custom template and confirm its snapshot through the API.
    await queueWriterTurn(request, project, [
      tool('submit_outline', {
        title: '自定义模板验收',
        understanding: { audience: '项目团队', duration: '约 5 分钟', assumptions: [] },
        slides: [
          { layout: 'cover', title: '自定义模板验收', points: ['母版配色与前景装饰'] },
          { layout: 'table', title: '原生内容核对', points: ['表格保持可编辑'] },
        ],
      }),
    ]);
    await page.getByLabel('这份 PPT 讲什么').fill('验证导入 PPT 的自定义模板从预览到导出');
    await page.getByRole('button', { name: /^生成大纲/ }).click();
    await expect(page).toHaveURL(/\/ppt\/[0-9a-f-]+$/);
    const deckId = new URL(page.url()).pathname.split('/').at(-1);
    if (deckId === undefined || deckId === '') throw new Error('Expected the created deck id');
    const storedResponse = await request.get(`${API_BASE}/decks/${deckId}`, { headers: AUTH });
    expect(storedResponse.ok()).toBe(true);
    const stored = await storedResponse.json();
    expect(stored).toMatchObject({
      id: deckId,
      theme: 'default',
      template: { id: created.id, name: templateName, fontFamily: 'SimSun', palette: created.palette },
    });
    expect(stored.template.decorations).toHaveLength(2);

    await queueWriterTurn(request, project, [
      slide(1, { layout: 'cover', title: '自定义模板验收', subtitle: '从已有 PPT 生成模板' }, '先展示模板外观。'),
      slide(
        2,
        {
          layout: 'table',
          title: '原生内容核对',
          columns: ['检查项', '结果'],
          rows: [
            ['正文', '原生文本'],
            ['表格', '原生可编辑'],
          ],
        },
        '逐项核对表格数据。',
      ),
    ]);
    await page.getByRole('button', { name: '确认大纲，开始制作' }).click();
    await expect(page.getByTestId('slide-thumb')).toHaveCount(2);

    const preview = page.getByTestId('slide-preview');
    let previewCanvas = preview.getByTestId('slide-canvas');
    await expect(previewCanvas).toHaveAttribute('data-deck-template', created.id);
    await expect(previewCanvas).toHaveAttribute('data-deck-theme', 'default');
    await expect(preview.locator('img[data-spdb-asset]')).toHaveCount(0);
    await expect(preview.locator('img[data-deck-asset="background"]')).toHaveCount(1);
    await expect(preview.locator('img[data-deck-asset="foreground"]')).toHaveCount(1);
    await expect
      .poll(() =>
        preview
          .locator('img[data-deck-asset]')
          .evaluateAll((images) => images.every((image) => (image as HTMLImageElement).naturalWidth > 0)),
      )
      .toBe(true);
    await expect
      .poll(() => previewCanvas.evaluate((el) => getComputedStyle(el).backgroundColor))
      .toBe(rgbOf(created.palette.bg ?? ''));
    await expect.poll(() => previewCanvas.evaluate((el) => getComputedStyle(el).fontFamily)).toContain('SimSun');
    expect(
      await previewCanvas.evaluate((canvas) => {
        const background = canvas.querySelector<HTMLElement>('img[data-deck-asset="background"]');
        const content = background?.parentElement?.nextElementSibling ?? null;
        const foreground = canvas.querySelector<HTMLElement>('img[data-deck-asset="foreground"]');
        return [background, content, foreground].map((element) =>
          element === null ? null : getComputedStyle(element).zIndex,
        );
      }),
    ).toEqual(['0', '1', '2']);

    const style = page.getByLabel('风格');
    await expect(style).toHaveValue(`template:${created.id}`);
    await page.reload();
    previewCanvas = page.getByTestId('slide-preview').getByTestId('slide-canvas');
    await expect(previewCanvas).toHaveAttribute('data-deck-template', created.id);
    await expect(page.getByLabel('风格')).toHaveValue(`template:${created.id}`);
    await expect(page.locator('img[data-deck-asset]').first()).toBeVisible();

    // Switching to a built-in style clears the snapshot; selecting the saved template restores it.
    await page.getByLabel('风格').selectOption('theme:default');
    await expect(page.getByLabel('风格')).toHaveValue('theme:default');
    await expect(previewCanvas).not.toHaveAttribute('data-deck-template', created.id);
    await expect(previewCanvas).toHaveAttribute('data-deck-theme', 'default');
    await expect(page.getByTestId('slide-preview').locator('img[data-deck-asset]')).toHaveCount(0);
    const builtInResponse = await request.get(`${API_BASE}/decks/${deckId}`, { headers: AUTH });
    expect((await builtInResponse.json()).template).toBeNull();
    await page.getByLabel('风格').selectOption(`template:${created.id}`);
    await expect(previewCanvas).toHaveAttribute('data-deck-template', created.id);
    await expect(page.getByTestId('slide-preview').locator('img[data-deck-asset]')).toHaveCount(2);

    // Export keeps both decoration layers and the native text/table while deduplicating repeated slide media.
    const exportButton = page.getByRole('button', { name: '导出 PowerPoint' });
    await expect(exportButton).toBeEnabled();
    const downloaded = page.waitForEvent('download');
    await exportButton.click();
    const file = await downloaded;
    expect(file.suggestedFilename()).toBe('自定义模板验收.pptx');
    const entries = unzipEntries(readFileSync(await file.path()));
    const slides = [...entries.entries()].filter(([name]) => /^ppt\/slides\/slide\d+\.xml$/.test(name));
    expect(slides).toHaveLength(2);
    const slideXml = slides.map(([, bytes]) => bytes.toString('utf8')).join('\n');
    expect(slideXml).toContain('自定义模板验收');
    expect(slideXml).toContain('原生可编辑');
    expect(slideXml.match(/<a:tbl>/g)).toHaveLength(1);
    expect(slideXml).toContain('SimSun');
    expect(slideXml.toUpperCase()).toContain((created.palette.ink ?? '').slice(1).toUpperCase());
    expect(slideXml).not.toContain('SPDB_BANK');
    for (const [name, bytes] of slides) {
      const xml = bytes.toString('utf8');
      const objects = xml.match(/<p:(?:sp|graphicFrame|pic|grpSp|cxnSp)>/g) ?? [];
      expect(objects.filter((object) => object === '<p:pic>')).toHaveLength(1);
      expect(objects.at(-1)).toBe('<p:pic>');
      if (name.endsWith('slide2.xml')) expect(objects).toContain('<p:graphicFrame>');
      const rels = entries.get(`${name.replace('slides/', 'slides/_rels/')}.rels`)?.toString('utf8') ?? '';
      expect(rels).toContain('Target="../slideLayouts/slideLayout2.xml"');
      expect(rels).toMatch(/Target="\.\.\/media\/image-\d+-\d+\.jpeg"/);
      expect(rels).not.toMatch(/Target="\.\.\/media\/image-\d+-\d+\.png"/);
    }
    const customLayout = [...entries.entries()].find(
      ([name, bytes]) =>
        name.startsWith('ppt/slideLayouts/slideLayout') &&
        bytes.toString('utf8').includes('name="CUSTOM_TEMPLATE_BODY"'),
    );
    if (customLayout === undefined) throw new Error('Expected the custom template layout');
    const layoutXml = customLayout[1].toString('utf8');
    expect(layoutXml.match(/<p:pic>/g)).toHaveLength(1);
    expect(layoutXml.toUpperCase()).toContain((created.palette.bg ?? '').slice(1).toUpperCase());
    expect(layoutXml).not.toContain('SPDB_BANK');
    const media = [...entries.entries()].filter(([name]) => /^ppt\/media\/.+/.test(name));
    expect(media).toHaveLength(2);
    expect(media.map(([name]) => name.split('.').at(-1)).sort()).toEqual(['jpeg', 'png']);
    expect(media.find(([name]) => name.endsWith('.png'))?.[1].subarray(0, 8)).toEqual(
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    );
    expect(media.find(([name]) => name.endsWith('.jpeg'))?.[1].subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    const notesXml = [...entries.entries()]
      .filter(([name]) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(name))
      .map(([, bytes]) => bytes.toString('utf8'))
      .join('\n');
    expect(notesXml).toContain('逐项核对表格数据。');

    // Print renders the same snapshot and waits for both master layers on every page.
    await page.goto(`/ppt/${deckId}/print`);
    const print = page.getByTestId('ppt-print');
    await expect(print.getByTestId('slide-canvas')).toHaveCount(2);
    const printedAssets = print.locator('img[data-deck-asset]');
    await expect(printedAssets).toHaveCount(4);
    await expect(print.locator('img[data-spdb-asset]')).toHaveCount(0);
    await expect
      .poll(() =>
        printedAssets.evaluateAll((images) => images.every((image) => (image as HTMLImageElement).naturalWidth > 0)),
      )
      .toBe(true);

    // Delete the selected template in the new-PP builder: it falls back to the default bank theme.
    await page.goto(`/ppt/new?projectId=${project.id}`);
    const freshPicker = page.getByRole('radiogroup', { name: '风格' });
    await expect(freshPicker.getByRole('radio')).toHaveCount(7);
    const selectedCustom = freshPicker.getByRole('radio').last();
    await selectedCustom.locator('..').click();
    await expect(selectedCustom).toBeChecked();
    await page.getByRole('button', { name: `删除模板 ${templateName}` }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText(templateName);
    await dialog.getByRole('button', { name: '删除', exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(freshPicker.getByRole('radio')).toHaveCount(6);
    await expect(freshPicker.getByRole('radio').first()).toBeChecked();
    expect((await listTemplates()).some((template) => template.id === created.id)).toBe(false);

    // The existing deck keeps its immutable snapshot and shows the saved-in-deck option after catalog deletion.
    await page.goto(`/ppt/${deckId}`);
    previewCanvas = page.getByTestId('slide-preview').getByTestId('slide-canvas');
    await expect(previewCanvas).toHaveAttribute('data-deck-template', created.id);
    await expect(page.getByTestId('slide-preview').locator('img[data-deck-asset]')).toHaveCount(2);
    await expect
      .poll(() => previewCanvas.evaluate((el) => getComputedStyle(el).backgroundColor))
      .toBe(rgbOf(created.palette.bg ?? ''));
    const savedStyle = page.getByLabel('风格');
    await expect(savedStyle).toHaveValue(`template:${created.id}`);
    await expect(savedStyle.locator('option:checked')).toHaveText(`${templateName}（已保存到这份 PPT）`);
  } finally {
    const remaining = await listTemplates();
    for (const template of remaining) {
      if (!beforeIds.has(template.id) || template.name === templateName) {
        await request.delete(`${API_BASE}/deck-templates/${template.id}`, { headers: AUTH });
      }
    }
  }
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
