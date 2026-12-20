import { inflateRawSync } from 'node:zlib';
import { type DeckDTO, DeckStatus, type DeckTemplateDTO, type SlideContent, SlideLayout, ThemeId } from '@aw/shared';
import { describe, expect, it } from 'vitest';
import type { ResolvedDeckTemplate } from '../template-queries.ts';
import { deckToPptx } from './pptx.ts';

function unzip(bytes: Uint8Array): Map<string, Buffer> {
  const buffer = Buffer.from(bytes);
  const directoryEnd = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (directoryEnd < 0) throw new Error('Missing ZIP directory');
  const count = buffer.readUInt16LE(directoryEnd + 10);
  let position = buffer.readUInt32LE(directoryEnd + 16);
  const entries = new Map<string, Buffer>();
  for (let i = 0; i < count; i += 1) {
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
    entries.set(name, method === 0 ? payload : inflateRawSync(payload));
    position += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

// 1×1 transparent PNG data URL for verifying master-level media embedding in Node tests.
const TINY_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const PAGES: SlideContent[] = [
  { layout: SlideLayout.Cover, title: '季度经营复盘', subtitle: '客户与产品专题' },
  { layout: SlideLayout.Section, title: '第一部分', subtitle: '关键进展' },
  { layout: SlideLayout.Bullets, title: '本季度的三件事', bullets: ['客户覆盖扩大', '交付质量提升'] },
  {
    layout: SlideLayout.TwoColumn,
    title: '机会与挑战',
    left: { heading: '机会', bullets: ['需求持续增长'] },
    right: { heading: '挑战', bullets: ['交付周期波动'] },
  },
  {
    layout: SlideLayout.Cards,
    title: '两个重点',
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
      ['满意度', '90%', '93%'],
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
  { layout: SlideLayout.Ending, title: '感谢聆听', subtitle: '欢迎交流与指正' },
];

const SAMPLE_TEMPLATE: DeckTemplateDTO = {
  id: 'tpl-corp',
  name: '企业汇报模板',
  sourceFileName: 'corp.pptx',
  palette: {
    bg: '#ffffff',
    surface: '#f2f6fb',
    ink: '#17233c',
    sub: '#4c5c75',
    accent: '#00529b',
    fill: '#00529b',
    onFill: '#ffffff',
    line: '#c9d6e5',
    codeBg: '#10233f',
    codeInk: '#f2f7ff',
  },
  roles: {
    cover: {
      frame: { x: 100, y: 180, w: 1000, h: 420 },
      titleBox: { x: 100, y: 210, w: 1000, h: 185 },
      bg: '#ffffff',
      ink: '#17233c',
      sub: '#4c5c75',
      accent: '#00529b',
      titleSize: 60,
      hasImage: true,
      imageMime: 'image/png',
    },
    section: {
      frame: { x: 100, y: 96, w: 900, h: 500 },
      titleBox: { x: 100, y: 96, w: 900, h: 180 },
      bg: '#003a70',
      ink: '#ffffff',
      sub: '#e6eef8',
      accent: '#ffffff',
      titleSize: 58,
      hasImage: true,
      imageMime: 'image/png',
    },
    content: {
      frame: { x: 88, y: 64, w: 1104, h: 566 },
      bg: '#ffffff',
      ink: '#17233c',
      sub: '#4c5c75',
      accent: '#00529b',
      titleSize: 44,
      hasImage: true,
      imageMime: 'image/png',
    },
    ending: {
      frame: { x: 140, y: 200, w: 1000, h: 320 },
      titleBox: { x: 140, y: 220, w: 1000, h: 160 },
      bg: '#0b2545',
      ink: '#ffffff',
      sub: '#dbeafe',
      accent: '#ffffff',
      titleSize: 60,
      align: 'center',
      hasImage: true,
      imageMime: 'image/png',
    },
  },
  isDefault: true,
  createdAt: 1,
  updatedAt: 1,
};

function makeDeck(templateId: string | null): DeckDTO {
  const now = 1_700_000_000_000;
  return {
    id: 'deck-test',
    title: '模板导出验收',
    brief: '验证全部 11 种版式',
    theme: ThemeId.Codex,
    templateId,
    status: DeckStatus.Ready,
    slideCountTarget: PAGES.length,
    project: null,
    materials: [],
    understanding: { audience: '团队', duration: '10 分钟', assumptions: [] },
    outlineConfirmed: true,
    slides: PAGES.map((content, index) => ({
      id: `slide-${index + 1}`,
      seq: index + 1,
      layout: content.layout,
      title: 'title' in content ? content.title : `第 ${index + 1} 页`,
      points: [],
      content,
      notes: index === 0 ? '开场说明本次复盘范围。' : index === 10 ? '致谢收尾。' : '',
      hasPrevious: false,
      updatedAt: now,
    })),
    runs: [],
    createdAt: now,
    updatedAt: now,
  };
}

describe('PowerPoint 导出（含自定义四角色模板与尾页版式）', () => {
  it('使用自定义模板导出 11 页：4 套命名版式、原生文本与表格、无幻灯片内图片并保留讲稿', async () => {
    const resolved: ResolvedDeckTemplate = {
      template: SAMPLE_TEMPLATE,
      assets: { cover: TINY_PNG, section: TINY_PNG, content: TINY_PNG, ending: TINY_PNG },
    };
    const entries = unzip(await deckToPptx(makeDeck(SAMPLE_TEMPLATE.id), resolved));
    const slides = [...entries.entries()].filter(([name]) => /^ppt\/slides\/slide\d+\.xml$/.test(name));
    expect(slides).toHaveLength(PAGES.length);
    expect(
      [...entries.keys()].filter((n) => /^ppt\/slideLayouts\/slideLayout\d+\.xml$/.test(n)).length,
    ).toBeGreaterThanOrEqual(4);
    expect([...entries.keys()].filter((n) => /^ppt\/media\/.+/.test(n)).length).toBeGreaterThanOrEqual(1);

    const slideXml = slides.map(([, bytes]) => bytes.toString('utf8')).join('\n');
    expect(slideXml).toContain('季度经营复盘');
    expect(slideXml).toContain('感谢聆听');
    expect(slideXml.match(/<a:tbl>/g)).toHaveLength(1);
    expect(slideXml).not.toContain('<p:pic>');

    const notes = [...entries.entries()].filter(([name]) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(name));
    expect(notes.length).toBeGreaterThanOrEqual(2);
    expect(notes.map(([, b]) => b.toString('utf8')).join('\n')).toContain('致谢收尾。');
  });

  it('内置风格不写入模板媒体，仍支持 11 种版式含尾页', async () => {
    const entries = unzip(await deckToPptx(makeDeck(null), null));
    expect([...entries.keys()].filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))).toHaveLength(PAGES.length);
    expect([...entries.keys()].filter((n) => /^ppt\/media\/.+/.test(n))).toHaveLength(0);
  });

  it('尾页标记 staticVisual 时不叠加动态标题文字，仍保留母版底图与讲稿（#300）', async () => {
    const baseEnding = SAMPLE_TEMPLATE.roles.ending;
    if (baseEnding === null) throw new Error('expected sample ending role');
    const staticEndingTemplate: DeckTemplateDTO = {
      ...SAMPLE_TEMPLATE,
      roles: {
        ...SAMPLE_TEMPLATE.roles,
        ending: {
          ...baseEnding,
          staticVisual: true,
        },
      },
    };
    const resolved: ResolvedDeckTemplate = {
      template: staticEndingTemplate,
      assets: { cover: TINY_PNG, section: TINY_PNG, content: TINY_PNG, ending: TINY_PNG },
    };
    const entries = unzip(await deckToPptx(makeDeck(staticEndingTemplate.id), resolved));
    const lastSlideXml = entries.get(`ppt/slides/slide${PAGES.length}.xml`)?.toString('utf8') ?? '';
    expect(lastSlideXml).not.toContain('感谢聆听');
    expect(lastSlideXml).not.toContain('欢迎交流与指正');
    const notes = [...entries.entries()]
      .filter(([name]) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(name))
      .map(([, b]) => b.toString('utf8'))
      .join('\n');
    expect(notes).toContain('致谢收尾。');
  });
});
