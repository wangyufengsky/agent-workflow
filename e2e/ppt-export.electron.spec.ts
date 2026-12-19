import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { DeckTemplateSnapshotDTO } from '@aw/shared';
import { type ElectronApplication, _electron as electron, expect, test } from '@playwright/test';
import { unzipEntries } from './ppt-zip.ts';

// PDF / PPTX export in the built app (23 §6.1): main prints or exports the view and saves the file. No opencode or
// model is needed: a made PPT is written into the app's database between two launches, and the save dialog is
// answered in main.

const PAGES = [
  { layout: 'cover', title: '订单服务退款改造', subtitle: '第 42 周' },
  { layout: 'section', title: '第一部分', subtitle: '退款改造进展' },
  { layout: 'bullets', title: '列表接口在大数据量下超时', bullets: ['十万条以上要 **8 秒**', '导出只能凌晨跑'] },
  { layout: 'quote', quote: '可以全量上线。' },
  {
    layout: 'table',
    title: '模板检查项',
    columns: ['检查项', '结果'],
    rows: [
      ['正文', '原生文本'],
      ['表格', '原生可编辑'],
    ],
  },
];
const NOTES = ['', '', '', '', '逐项核对表格数据。'];

const CUSTOM_TEMPLATE: DeckTemplateSnapshotDTO = {
  id: 'custom-export-template',
  name: '客户模板导出验收',
  palette: {
    bg: '#102030',
    surface: '#203040',
    ink: '#f5f7fa',
    sub: '#d0d7e2',
    accent: '#79c0ff',
    fill: '#1f6feb',
    onFill: '#ffffff',
    line: '#5876a3',
    codeBg: '#0b1220',
    codeInk: '#e6edf3',
  },
  fontFamily: 'SimSun',
  decorations: [
    {
      dataUrl:
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAARSURBVBhXYxDRCPgPwgwwBgAxzAYtTNY4swAAAABJRU5ErkJggg==',
      x: 0,
      y: 0,
      w: 1280,
      h: 720,
      layer: 'background',
    },
    {
      dataUrl:
        'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAACAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDyqiiivij+6z//2Q==',
      x: 88,
      y: 48,
      w: 160,
      h: 80,
      layer: 'foreground',
    },
  ],
};

const userDataDir = mkdtempSync(join(tmpdir(), 'aw-e2e-pdf-'));
let app: ElectronApplication;

const launch = () => electron.launch({ args: ['apps/desktop', `--user-data-dir=${userDataDir}`] });

/** The workbench route belongs to the app shell, which is available once a project exists. */
function seedProject(): void {
  const db = new DatabaseSync(join(userDataDir, 'app.db'));
  const id = randomUUID();
  const now = Date.now();
  db.prepare(
    `insert into projects (id, name, slug, repo_path, default_branch, created_at, updated_at)
      values (?, '导出验收项目', ?, ?, 'main', ?, ?)`,
  ).run(id, `project-${id}`, join(userDataDir, 'project'), now, now);
  db.close();
}

/** A PPT whose outline is confirmed and every page made, as the backend would have stored it (10 §4d). */
function seedDeck(
  theme: string,
  template: DeckTemplateSnapshotDTO | null = null,
  title = theme === 'spdb_bank' ? '浦发模板导出验收' : '订单服务退款改造',
): string {
  const db = new DatabaseSync(join(userDataDir, 'app.db'));
  const id = randomUUID();
  const now = Date.now();
  db.prepare(
    `insert into decks (id, project_id, title, title_edited, brief, slide_count_target, theme, template, understanding,
      outline_confirmed_at, created_at, updated_at) values (?, null, ?, 0, ?, null, ?, ?, null, ?, ?, ?)`,
  ).run(id, title, '向团队汇报', theme, template === null ? null : JSON.stringify(template), now, now, now);
  const slide = db.prepare(
    `insert into deck_slides (id, deck_id, seq, layout, title, points, content, notes, previous, updated_at)
      values (?, ?, ?, ?, ?, '[]', ?, ?, null, ?)`,
  );
  for (const [i, content] of PAGES.entries()) {
    slide.run(randomUUID(), id, i + 1, content.layout, `第 ${i + 1} 页`, JSON.stringify(content), NOTES[i] ?? '', now);
  }
  db.close();
  return id;
}

test.beforeAll(async () => {
  // The first launch creates and migrates the database; the PPT is written while the app is closed.
  app = await launch();
  await expect((await app.firstWindow()).getByRole('heading', { name: '欢迎使用 Agent Workflow' })).toBeVisible();
  await app.close();
});
test.afterAll(() => app.close());

test('桌面导出：内置主题、浦发与自定义模板的 PDF / PPTX 均可读回；不存在的 PPT 明确报错', async () => {
  const legacyId = seedDeck('claude_code');
  const legacySaved = join(userDataDir, 'legacy.pdf');
  app = await launch();
  const page = await app.firstWindow();
  await expect(page.getByRole('heading', { name: '欢迎使用 Agent Workflow' })).toBeVisible();
  // The user would pick the file in the save dialog.
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath });
  }, legacySaved);

  const exported = await page.evaluate((id) => window.aw?.exportPdf(id, 'legacy.pdf'), legacyId);
  expect(exported).toEqual({ ok: true, path: legacySaved });
  const legacyPdf = readFileSync(legacySaved);
  expect(legacyPdf.subarray(0, 4).toString('latin1')).toBe('%PDF');
  expect(legacyPdf.toString('latin1').match(/\/Type\s*\/Page\b/g)).toHaveLength(PAGES.length);
  expect(legacyPdf.toString('latin1')).not.toMatch(/\/Subtype\s*\/Image\b/);

  const spdbId = seedDeck('spdb_bank');
  const spdbSaved = join(userDataDir, 'spdb.pdf');
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath });
  }, spdbSaved);
  const spdbExported = await page.evaluate((id) => window.aw?.exportPdf(id, 'spdb.pdf'), spdbId);
  expect(spdbExported).toEqual({ ok: true, path: spdbSaved });
  const spdbPdf = readFileSync(spdbSaved);
  expect(spdbPdf.subarray(0, 4).toString('latin1')).toBe('%PDF');
  expect(spdbPdf.toString('latin1').match(/\/Type\s*\/Page\b/g)).toHaveLength(PAGES.length);
  expect(spdbPdf.toString('latin1').match(/\/Subtype\s*\/Image\b/g)?.length ?? 0).toBeGreaterThanOrEqual(4);

  const missing = await page.evaluate(() => window.aw?.exportPdf('no-such-deck', 'deck.pdf'));
  expect(missing).toMatchObject({ ok: false, error: { code: 'DECK_NOT_FOUND' } });

  const customId = seedDeck('default', CUSTOM_TEMPLATE, '自定义模板导出验收');
  const customSaved = join(userDataDir, 'custom.pdf');
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath });
  }, customSaved);
  const customExported = await page.evaluate((id) => window.aw?.exportPdf(id, 'custom.pdf'), customId);
  expect(customExported).toEqual({ ok: true, path: customSaved });
  const customPdf = readFileSync(customSaved);
  const customPdfText = customPdf.toString('latin1');
  expect(customPdf.subarray(0, 4).toString('latin1')).toBe('%PDF');
  expect(customPdfText.match(/\/Type\s*\/Page\b/g)).toHaveLength(PAGES.length);
  // Chromium shares each identical template image across pages: two image objects, both referenced on all pages.
  expect(customPdfText.match(/\/Subtype\s*\/Image\b/g)).toHaveLength(2);
  const pageImages = [...customPdfText.matchAll(/\/XObject\s*<<([^>]+)>>/g)].map(
    ([, references]) => references?.match(/\/X\w+\s+\d+\s+0\s+R/g)?.length ?? 0,
  );
  expect(pageImages).toEqual(Array.from({ length: PAGES.length }, () => 2));

  const customPptx = join(userDataDir, 'custom.pptx');
  seedProject();
  await page.goto(new URL(`/ppt/${customId}`, page.url()).href);
  const preview = page.getByTestId('slide-preview');
  const canvas = preview.getByTestId('slide-canvas');
  await expect(canvas).toHaveAttribute('data-deck-template', CUSTOM_TEMPLATE.id);
  await expect(canvas).toContainText('订单服务退款改造');
  await expect(preview.locator('img[data-deck-asset="background"]')).toHaveCount(1);
  await expect(preview.locator('img[data-deck-asset="foreground"]')).toHaveCount(1);
  await expect(page.getByLabel('风格')).toHaveValue(`template:${CUSTOM_TEMPLATE.id}`);

  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath });
  }, customPptx);
  await page.getByRole('button', { name: '导出 PowerPoint' }).click();
  await expect.poll(() => existsSync(customPptx), { timeout: 15_000 }).toBe(true);

  const entries = unzipEntries(readFileSync(customPptx));
  const masters = [...entries.entries()].filter(([name]) => /^ppt\/slideMasters\/slideMaster\d+\.xml$/.test(name));
  expect(masters).toHaveLength(1);
  const customLayout = [...entries.entries()].find(
    ([name, bytes]) =>
      name.startsWith('ppt/slideLayouts/slideLayout') && bytes.toString('utf8').includes('name="CUSTOM_TEMPLATE_BODY"'),
  );
  if (customLayout === undefined) throw new Error('Expected the custom template layout');
  const [layoutName, layoutBytes] = customLayout;
  const layoutXml = layoutBytes.toString('utf8');
  expect(layoutXml.match(/<p:pic>/g)).toHaveLength(1);
  expect(layoutXml).toContain('102030');
  expect(layoutXml).not.toContain('SPDB_BANK');
  const layoutRels = entries
    .get(`${layoutName.replace('slideLayouts/', 'slideLayouts/_rels/')}.rels`)
    ?.toString('utf8');
  const layoutFile = layoutName.split('/').at(-1) ?? '';

  const slides = [...entries.entries()].filter(([name]) => /^ppt\/slides\/slide\d+\.xml$/.test(name));
  expect(slides).toHaveLength(PAGES.length);
  const slideXml = slides.map(([, bytes]) => bytes.toString('utf8')).join('\n');
  expect(slideXml).toContain('订单服务退款改造');
  expect(slideXml).toContain('原生可编辑');
  expect(slideXml.match(/<a:tbl>/g)).toHaveLength(1);
  expect(slideXml).toContain(CUSTOM_TEMPLATE.fontFamily);
  expect(slideXml.toUpperCase()).toContain(CUSTOM_TEMPLATE.palette.ink.slice(1).toUpperCase());
  expect(slideXml).toContain('prst="roundRect"');
  expect(slideXml).not.toContain('SPDB_BANK');
  for (const [name, bytes] of slides) {
    const xml = bytes.toString('utf8');
    const objects = xml.match(/<p:(?:sp|graphicFrame|pic|grpSp|cxnSp)>/g) ?? [];
    expect(objects.filter((object) => object === '<p:pic>')).toHaveLength(1);
    expect(objects.at(-1)).toBe('<p:pic>');
    if (xml.includes('<a:tbl>')) expect(objects).toContain('<p:graphicFrame>');
    const rels = entries.get(`${name.replace('slides/', 'slides/_rels/')}.rels`)?.toString('utf8') ?? '';
    expect(rels).toContain(`Target="../slideLayouts/${layoutFile}"`);
    expect(rels).toMatch(/Target="\.\.\/media\/image-\d+-\d+\.jpeg"/);
    expect(rels).not.toMatch(/Target="\.\.\/media\/image-\d+-\d+\.png"/);
  }
  expect(layoutRels).toMatch(/Target="\.\.\/media\/image-\d+-\d+\.png"/);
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
});
