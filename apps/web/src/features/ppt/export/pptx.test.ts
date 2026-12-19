import { inflateRawSync } from 'node:zlib';
import { type DeckDTO, DeckStatus, DeckThemeId, type SlideContent, SlideLayout } from '@aw/shared';
import { describe, expect, it } from 'vitest';
import { deckToPptx } from './pptx.ts';

function unzip(bytes: Uint8Array): Map<string, Buffer> {
  const buffer = Buffer.from(bytes);
  const directoryEnd = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (directoryEnd < 0) throw new Error('Missing ZIP directory');
  const count = buffer.readUInt16LE(directoryEnd + 10);
  let position = buffer.readUInt32LE(directoryEnd + 16);
  const entries = new Map<string, Buffer>();
  for (let i = 0; i < count; i += 1) {
    if (buffer.readUInt32LE(position) !== 0x02014b50) throw new Error('Invalid ZIP directory entry');
    const method = buffer.readUInt16LE(position + 10);
    const compressed = buffer.readUInt32LE(position + 20);
    const nameLength = buffer.readUInt16LE(position + 28);
    const extraLength = buffer.readUInt16LE(position + 30);
    const commentLength = buffer.readUInt16LE(position + 32);
    const local = buffer.readUInt32LE(position + 42);
    const name = buffer.toString('utf8', position + 46, position + 46 + nameLength);
    const localNameLength = buffer.readUInt16LE(local + 26);
    const localExtraLength = buffer.readUInt16LE(local + 28);
    const dataStart = local + 30 + localNameLength + localExtraLength;
    const payload = buffer.subarray(dataStart, dataStart + compressed);
    if (method === 0) entries.set(name, payload);
    else if (method === 8) entries.set(name, inflateRawSync(payload));
    else throw new Error(`Unexpected ZIP compression method ${method}`);
    position += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

const PAGES: SlideContent[] = [
  { layout: SlideLayout.Cover, title: '季度经营复盘', subtitle: '客户与产品专题' },
  { layout: SlideLayout.Section, title: '第一部分', subtitle: '关键进展' },
  { layout: SlideLayout.Bullets, title: '本季度的三件事', bullets: ['客户覆盖扩大', '交付质量提升', '服务效率改善'] },
  {
    layout: SlideLayout.TwoColumn,
    title: '机会与挑战',
    left: { heading: '机会', bullets: ['需求持续增长'] },
    right: { heading: '挑战', bullets: ['交付周期波动'] },
  },
  {
    layout: SlideLayout.Cards,
    title: '三个重点',
    cards: [
      { heading: '客户', body: '完善重点客户经营' },
      { heading: '产品', body: '推动方案复制' },
    ],
  },
  {
    layout: SlideLayout.Steps,
    title: '落地路径',
    steps: [
      { label: '调研', detail: '明确需求' },
      { label: '试点', detail: '验证方案' },
      { label: '推广', detail: '扩大覆盖' },
    ],
  },
  {
    layout: SlideLayout.Stats,
    title: '阶段成果',
    stats: [
      { value: '12', label: '覆盖区域' },
      { value: '98%', label: '按时交付率' },
    ],
  },
  {
    layout: SlideLayout.Table,
    title: '指标完成情况',
    columns: ['指标', '目标', '进展'],
    rows: [
      ['客户覆盖', '100 户', '108 户'],
      ['方案交付', '20 项', '22 项'],
      ['满意度', '90%', '93%'],
      ['响应时间', '24 小时', '18 小时'],
      ['复购率', '80%', '84%'],
      ['重点项目', '8 个', '9 个'],
      ['培训覆盖', '500 人', '520 人'],
      ['验收通过', '100%', '100%'],
    ],
  },
  {
    layout: SlideLayout.Code,
    title: '接口示例',
    language: 'TypeScript',
    code: 'const ready = true;',
    caption: '返回状态示例',
  },
  { layout: SlideLayout.Quote, quote: '**客户体验**决定长期增长。', attribution: '季度总结' },
];

const CUSTOM_PALETTE = {
  bg: '#102030',
  surface: '#203040',
  fill: '#304050',
  ink: '#405060',
  sub: '#506070',
  accent: '#a0b0c0',
  onFill: '#ffffff',
  line: '#607080',
  codeBg: '#708090',
  codeInk: '#8090a0',
};

function deck(theme: DeckThemeId, template: DeckDTO['template'] = null): DeckDTO {
  const now = 1_700_000_000_000;
  return {
    id: 'deck-test',
    title: '浦发模板导出验收',
    brief: '使用虚构内容验证模板',
    theme,
    template,
    status: DeckStatus.Ready,
    slideCountTarget: PAGES.length,
    project: null,
    materials: [],
    understanding: { audience: '项目团队', duration: '约 10 分钟', assumptions: [] },
    outlineConfirmed: true,
    slides: PAGES.map((content, index) => ({
      id: `slide-${index + 1}`,
      seq: index + 1,
      layout: content.layout,
      title: 'title' in content ? (content.title ?? `第 ${index + 1} 页`) : `第 ${index + 1} 页`,
      points: [],
      content,
      notes: index === 0 ? '开场说明本次复盘范围。' : index === 7 ? '逐项讲解指标完成情况。' : '',
      hasPrevious: false,
      updatedAt: now,
    })),
    runs: [],
    createdAt: now,
    updatedAt: now,
  };
}

describe('PowerPoint 导出模板', () => {
  it('浦发文稿包含三种品牌母版，十种版式仍是原生可编辑内容并保留备注', async () => {
    const entries = unzip(await deckToPptx(deck(DeckThemeId.SpdbBank)));
    const slides = [...entries.entries()].filter(([name]) => /^ppt\/slides\/slide\d+\.xml$/.test(name));
    expect(slides).toHaveLength(PAGES.length);
    expect(
      [...entries.keys()].filter((name) => /^ppt\/slideLayouts\/slideLayout\d+\.xml$/.test(name)).length,
    ).toBeGreaterThanOrEqual(3);
    const masters = [...entries.entries()].filter(([name]) => /^ppt\/slideMasters\/slideMaster\d+\.xml$/.test(name));
    expect(masters).toHaveLength(1);
    expect([...entries.keys()].filter((name) => /^ppt\/media\/image-\d+-\d+\.png$/.test(name))).toHaveLength(4);
    const media = [...entries.entries()].filter(([name]) => /^ppt\/media\/image-\d+-\d+\.png$/.test(name));
    for (const [, bytes] of media) expect(bytes.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

    const slideXml = slides.map(([, bytes]) => bytes.toString('utf8')).join('\n');
    expect(slideXml).toContain('季度经营复盘');
    expect(slideXml).toContain('客户体验');
    expect(slideXml.match(/<a:tbl>/g)).toHaveLength(1);
    expect(slideXml).not.toContain('data:image');
    expect(slideXml).not.toContain('<p:pic>');

    const notes = [...entries.entries()].filter(([name]) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(name));
    expect(notes.length).toBeGreaterThanOrEqual(2);
    expect(notes.map(([, bytes]) => bytes.toString('utf8')).join('\n')).toContain('逐项讲解指标完成情况。');
  });

  it('原有风格继续导出普通母版，不带浦发品牌素材', async () => {
    const entries = unzip(await deckToPptx(deck(DeckThemeId.Codex)));
    expect([...entries.keys()].filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))).toHaveLength(PAGES.length);
    expect([...entries.keys()].filter((name) => /^ppt\/media\/.+/.test(name))).toHaveLength(0);
    expect([...entries.keys()].filter((name) => /^ppt\/slideMasters\/slideMaster\d+\.xml$/.test(name))).toHaveLength(1);
    expect(entries.get('ppt/presentation.xml')?.toString('utf8')).not.toContain('SPDB_BANK');
  });

  it('自定义模板设置配色、字体和母版装饰，正文与表格仍保持原生可编辑', async () => {
    const background =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAARSURBVBhXYxDRCPgPwgwwBgAxzAYtTNY4swAAAABJRU5ErkJggg==';
    const foreground =
      'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAACAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDyqiiivij+6z//2Q==';
    const entries = unzip(
      await deckToPptx(
        deck(DeckThemeId.SpdbBank, {
          id: 'template-test',
          name: '导入的客户模板',
          palette: CUSTOM_PALETTE,
          fontFamily: 'SimSun',
          decorations: [
            { dataUrl: background, x: 0, y: 0, w: 1280, h: 720, layer: 'background' },
            { dataUrl: foreground, x: 88, y: 48, w: 160, h: 80, layer: 'foreground' },
          ],
        }),
      ),
    );

    const masters = [...entries.entries()].filter(([name]) => /^ppt\/slideMasters\/slideMaster\d+\.xml$/.test(name));
    expect(masters).toHaveLength(1);
    const customLayout = [...entries.entries()].find(
      ([name, bytes]) =>
        name.startsWith('ppt/slideLayouts/slideLayout') &&
        bytes.toString('utf8').includes('name="CUSTOM_TEMPLATE_BODY"'),
    );
    expect(customLayout).toBeDefined();
    const [layoutName, layoutBytes] = customLayout ?? ['', Buffer.alloc(0)];
    const layoutXml = layoutBytes.toString('utf8');
    expect(layoutXml.match(/<p:pic>/g)).toHaveLength(1);
    expect(layoutXml.toUpperCase()).toContain('102030');
    expect(layoutXml).not.toContain('SPDB_BANK');
    const layoutRels =
      entries.get(`${layoutName.replace('slideLayouts/', 'slideLayouts/_rels/')}.rels`)?.toString('utf8') ?? '';

    const media = [...entries.entries()].filter(([name]) => /^ppt\/media\/.+/.test(name));
    expect(media).toHaveLength(2);
    expect(media.map(([name]) => name.match(/\.(png|jpeg|jpg)$/)?.[1]).sort()).toEqual(['jpeg', 'png']);
    expect(media.map(([, bytes]) => bytes)).toEqual(
      expect.arrayContaining([
        Buffer.from(background.split(',')[1] ?? '', 'base64'),
        Buffer.from(foreground.split(',')[1] ?? '', 'base64'),
      ]),
    );
    const pngName =
      media
        .find(([name]) => name.endsWith('.png'))?.[0]
        .split('/')
        .at(-1) ?? '';
    const jpegName =
      media
        .find(([name]) => name.endsWith('.jpeg'))?.[0]
        .split('/')
        .at(-1) ?? '';
    expect(layoutRels).toContain(`Target="../media/${pngName}"`);
    expect(layoutRels).not.toContain(`Target="../media/${jpegName}"`);

    const slides = [...entries.entries()].filter(([name]) => /^ppt\/slides\/slide\d+\.xml$/.test(name));
    const slideXml = slides.map(([, bytes]) => bytes.toString('utf8')).join('\n');
    expect(slideXml).not.toContain('SPDB_BANK');
    for (const [name] of slides) {
      const xml = entries.get(name)?.toString('utf8') ?? '';
      // OOXML paints spTree children in order: the foreground picture must follow every native object on each slide.
      const objects = xml.match(/<p:(?:sp|graphicFrame|pic|grpSp|cxnSp)>/g) ?? [];
      expect(objects.filter((object) => object === '<p:pic>')).toHaveLength(1);
      expect(objects.at(-1)).toBe('<p:pic>');
      if (name.endsWith('slide8.xml')) expect(objects).toContain('<p:graphicFrame>');
      const rels = entries.get(`${name.replace('slides/', 'slides/_rels/')}.rels`)?.toString('utf8') ?? '';
      expect(rels).toContain('Target="../slideLayouts/slideLayout2.xml"');
      expect(rels).toContain(`Target="../media/${jpegName}"`);
      expect(rels).not.toContain(`Target="../media/${pngName}"`);
    }
    expect(slideXml).toContain('季度经营复盘');
    expect(slideXml).toContain('客户体验');
    expect(slideXml.match(/<a:tbl>/g)).toHaveLength(1);
    expect(slideXml).toContain('prst="roundRect"');
    expect(slideXml).toContain('prst="ellipse"');
    expect(slideXml.toUpperCase()).toContain('405060');
    expect(slideXml).toContain('SimSun');
    const codeSlideXml = entries.get('ppt/slides/slide9.xml')?.toString('utf8') ?? '';
    expect(codeSlideXml).toContain('SimSun');
    expect(codeSlideXml).toContain('Consolas');
    expect(
      [...entries.keys()].filter((name) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(name)).length,
    ).toBeGreaterThanOrEqual(2);
  });

  it('无装饰的自定义模板保留底色与字体，但不增加图片媒体', async () => {
    const template = {
      id: 'template-plain',
      name: '无装饰模板',
      palette: CUSTOM_PALETTE,
      fontFamily: 'KaiTi',
      decorations: [],
    } satisfies NonNullable<DeckDTO['template']>;
    const entries = unzip(await deckToPptx(deck(DeckThemeId.Default, template)));
    expect([...entries.keys()].filter((name) => /^ppt\/media\/.+/.test(name))).toHaveLength(0);
    const slide2 = entries.get('ppt/slides/slide2.xml')?.toString('utf8') ?? '';
    expect(slide2.toUpperCase()).toContain('102030');
    expect(slide2).toContain('KaiTi');
    expect(slide2).not.toContain('<p:pic>');
    const slideXml = [...entries.entries()]
      .filter(([name]) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
      .map(([, bytes]) => bytes.toString('utf8'))
      .join('\n');
    expect(slideXml).toContain('KaiTi');
    expect(slideXml).not.toContain('Microsoft YaHei');
  });
});
