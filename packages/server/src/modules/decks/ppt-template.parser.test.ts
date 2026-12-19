import { crc32 } from 'node:zlib';
import {
  DECK_TEMPLATE_BYTES_MAX,
  DECK_TEMPLATE_DECORATIONS_MAX,
  DECK_TEMPLATE_IMAGE_BYTES_MAX,
  DECK_TEMPLATE_IMAGE_DATA_URL_MAX_CHARS,
  DECK_TEMPLATE_IMAGE_MAX_DIMENSION,
  DECK_TEMPLATE_IMAGE_MAX_PIXELS,
  DECK_TEMPLATE_UNZIPPED_BYTES_MAX,
  DECK_TEMPLATE_XML_BYTES_MAX,
  DeckTemplateLayer,
  ErrorCode,
} from '@aw/shared';
import { describe, expect, it } from 'vitest';
import {
  makePptx,
  ONE_BY_ONE_JPEG,
  ONE_BY_ONE_PNG,
  PPTX_PARTS,
  paddedPng,
  pptxParts,
  pptxPictureXml,
  pptxThemeXml,
} from '../../../test/helpers/pptx.ts';
import { makeZip } from '../../../test/helpers/zip.ts';
import { buildSlidePalette, contrastRatio, type ThemeColorScheme } from './ppt-template.colors.ts';
import { parsePptxTemplate, parseThemeXml, templateNameFromFilename } from './ppt-template.parser.ts';

const HEX = /^#[0-9a-f]{6}$/;
const PALETTE_FIELDS = [
  'bg',
  'surface',
  'ink',
  'sub',
  'accent',
  'fill',
  'onFill',
  'line',
  'codeBg',
  'codeInk',
] as const;

function expectPalette(palette: ReturnType<typeof buildSlidePalette>): void {
  for (const field of PALETTE_FIELDS) expect(palette[field], field).toMatch(HEX);
  for (const ink of [palette.ink, palette.sub, palette.accent]) {
    expect(contrastRatio(ink, palette.bg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(ink, palette.surface)).toBeGreaterThanOrEqual(4.5);
  }
  expect(contrastRatio(palette.onFill, palette.fill)).toBeGreaterThanOrEqual(4.5);
  expect(contrastRatio(palette.codeInk, palette.codeBg)).toBeGreaterThanOrEqual(4.5);
  expect(palette.fill).not.toBe(palette.bg);
  expect(contrastRatio(palette.line, palette.bg)).toBeGreaterThan(1.2);
}

async function parseValid(options: Parameters<typeof makePptx>[0] = {}, filename = '样稿.pptx') {
  return parsePptxTemplate(filename, makePptx(options));
}

function asInvalid(promise: Promise<unknown>): Promise<void> {
  return expect(promise).rejects.toMatchObject({ code: ErrorCode.DeckTemplateInvalid });
}

function asTooLarge(promise: Promise<unknown>): Promise<void> {
  return expect(promise).rejects.toMatchObject({ code: ErrorCode.DeckTemplateTooLarge });
}

function patch(buffer: Buffer, signature: number, patchAt: (result: Buffer, at: number) => void): Buffer {
  const result = Buffer.from(buffer);
  for (let at = 0; at + 4 <= result.length; at += 1) {
    if (result.readUInt32LE(at) === signature) {
      patchAt(result, at);
      return result;
    }
  }
  throw new Error(`Signature ${signature.toString(16)} not found`);
}

function pngWithSize(width: number, height: number): Buffer {
  const result = Buffer.from(ONE_BY_ONE_PNG);
  result.writeUInt32BE(width, 16);
  result.writeUInt32BE(height, 20);
  result.writeUInt32BE(crc32(result.subarray(12, 29)) >>> 0, 29);
  return result;
}

function jpegWithSize(width: number, height: number): Buffer {
  const result = Buffer.from(ONE_BY_ONE_JPEG);
  let at = 2;
  while (at + 4 <= result.length) {
    if (result[at] !== 0xff) throw new Error('Malformed JPEG fixture');
    const marker = result[at + 1];
    if (marker === 0xc0) {
      result.writeUInt16BE(height, at + 5);
      result.writeUInt16BE(width, at + 7);
      return result;
    }
    if (marker === 0xda || marker === 0xd9) break;
    at += 2 + result.readUInt16BE(at + 2);
  }
  throw new Error('JPEG SOF marker not found');
}

describe('PPTX 主题与调色板', () => {
  it('解析 srgbClr 与 sysClr/@lastClr，并输出全部小写不透明色值', () => {
    const parsed = parseThemeXml(
      pptxThemeXml({
        dk1: '123ABC',
        lt1: 'FEFEFE',
        accent1: '2F6CDE',
        minorEa: '微软雅黑',
        minorLatin: 'Aptos',
      }),
    );
    expect(parsed.fontFamily).toBe('微软雅黑');
    expect(parsed.palette).toMatchObject({ bg: '#fefefe', ink: '#123abc' });
    expectPalette(parsed.palette);
  });

  it.each([
    ['纯黑纯白', { dk1: '#000000', lt1: '#ffffff', accent1: '#00529b' }],
    ['深色主题', { dk1: '#f8f8f2', lt1: '#10121a', accent1: '#bd93f9' }],
    ['底色与主色相同', { dk1: '#ffffff', lt1: '#ffffff', accent1: '#ffffff' }],
    ['临界中灰底', { dk1: '#000000', lt1: '#777777', accent1: '#000000' }],
    ['高饱和浅黄底', { dk1: '#222222', lt1: '#ffff77', accent1: '#ffff00' }],
  ] as const)('%s：文字、填充与代码均达到 4.5:1', (_name, colors) => {
    const palette = buildSlidePalette({
      dk1: colors.dk1,
      lt1: colors.lt1,
      dk2: '#404040',
      lt2: null,
      accent1: colors.accent1,
      accent2: null,
      accent3: null,
      accent4: null,
      accent5: null,
      accent6: null,
    } satisfies ThemeColorScheme);
    expectPalette(palette);
  });

  it('字体优先 minor ea、minor latin、major ea、major latin，并过滤占位名', () => {
    expect(parseThemeXml(pptxThemeXml({ minorEa: '+mn-ea', minorLatin: '+mn-lt', majorEa: '宋体' })).fontFamily).toBe(
      '宋体',
    );
    expect(parseThemeXml(pptxThemeXml({ minorEa: '', minorLatin: 'Aptos', majorEa: '宋体' })).fontFamily).toBe('Aptos');
    expect(
      parseThemeXml(pptxThemeXml({ minorEa: '', minorLatin: '', majorEa: '', majorLatin: '' })).fontFamily,
    ).toBeNull();
    expect(parseThemeXml(pptxThemeXml({ minorEa: '字'.repeat(100) })).fontFamily).toHaveLength(80);
  });

  it('仅定义 dk1、lt1、accent1 时可以推导其余槽位，缺少必需色或 XML 非法则拒绝', async () => {
    const minimalTheme = `<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:themeElements><a:clrScheme name="x"><a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:accent1><a:srgbClr val="336699"/></a:accent1></a:clrScheme><a:fontScheme name="x"><a:majorFont/><a:minorFont/></a:fontScheme></a:themeElements></a:theme>`;
    expectPalette(parseThemeXml(minimalTheme).palette);
    await asInvalid(
      parseValid({ themeXml: minimalTheme.replace('<a:accent1><a:srgbClr val="336699"/></a:accent1>', '') }),
    );
    await asInvalid(
      parseValid({
        themeXml: minimalTheme.replace(
          '<a:accent1><a:srgbClr val="336699"/></a:accent1>',
          '<a:accent1><a:schemeClr val="accent1"/></a:accent1>',
        ),
      }),
    );
  });
});

describe('文件名与包结构', () => {
  it('取 basename、要求 .pptx（大小写不敏感）、清理控制字符并截到 80 字', () => {
    expect(templateNameFromFilename('目录\\季度汇报.PPTX')).toBe('季度汇报');
    expect(templateNameFromFilename('a\u0000b\u001fc.pptx')).toBe('abc');
    expect(templateNameFromFilename('.pptx')).toBe('自定义模板');
    expect(templateNameFromFilename(`${'长'.repeat(100)}.pptx`)).toHaveLength(80);
    expect(() => templateNameFromFilename('旧稿.ppt')).toThrow(
      expect.objectContaining({ code: ErrorCode.DeckTemplateInvalid }),
    );
  });

  it('沿 slide→layout→master 的 .rels 关系定位，不依赖编号或 XML 内 ID 元素', async () => {
    const parsed = await parseValid();
    expect(parsed.name).toBe('样稿');
    expect(parsed.fontFamily).toBe('Aptos');
    expect(parsed.decorations).toEqual([]);
    expect(PPTX_PARTS.master).not.toContain('1.xml');
    expect(PPTX_PARTS.theme).not.toContain('1.xml');
  });

  it('没有 slide 时使用 presentation 中的第一个 sldMasterId', async () => {
    const parsed = await parseValid({ noSlides: true });
    expect(parsed.fontFamily).toBe('Fallback Font');
  });

  it('接受 1% 容差内的 16:9，拒绝 4:3', async () => {
    await expect(parseValid({ slideWidth: 12_200_000, slideHeight: 6_858_000 })).resolves.toBeDefined();
    await asInvalid(parseValid({ slideWidth: 9_144_000, slideHeight: 6_858_000 }));
  });

  it('拒绝损坏包、旧 PPT、加密标记、ZIP64、路径穿越和重复部件', async () => {
    await asInvalid(parsePptxTemplate('损坏.pptx', Buffer.from('not a zip')));
    await asInvalid(
      parsePptxTemplate('旧稿.pptx', Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0])),
    );
    const valid = makePptx();
    const encrypted = Buffer.from(valid);
    encrypted.writeUInt16LE(1, 6);
    await asInvalid(parsePptxTemplate('加密.pptx', encrypted));
    const zip64 = patch(valid, 0x06054b50, (result, at) => {
      result.writeUInt16LE(0xffff, at + 10);
    });
    await asInvalid(parsePptxTemplate('zip64.pptx', zip64));
    const badCrc = Buffer.from(valid);
    const central = badCrc.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    badCrc.writeUInt32LE((badCrc.readUInt32LE(central + 16) ^ 0xffffffff) >>> 0, central + 16);
    await asInvalid(parsePptxTemplate('crc.pptx', badCrc));
    await asInvalid(parseValid({ extraParts: [{ name: '../evil.xml', content: '<x/>' }] }));
    await asInvalid(parseValid({ extraParts: [{ name: PPTX_PARTS.presentation, content: '<x/>' }] }));
  });

  it('拒绝不支持压缩、损坏 XML、DOCTYPE 与实体引用', async () => {
    const unsupported = Buffer.from(makePptx());
    unsupported.writeUInt16LE(99, 8);
    const central = unsupported.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    if (central < 0) throw new Error('Missing central directory');
    unsupported.writeUInt16LE(99, central + 10);
    await asInvalid(parsePptxTemplate('压缩.pptx', unsupported));
    await asInvalid(
      parseValid({
        presentationXml: `<!DOCTYPE presentation [<!ENTITY x "boom">]><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:sldSz cx="12192000" cy="6858000"/></p:presentation>`,
      }),
    );
    await asInvalid(
      parseValid({
        themeXml: pptxThemeXml().replace('<a:theme ', '<a:theme bad="&unknown;" '),
      }),
    );
    await asInvalid(parseValid({ presentationXml: '<p:presentation>' }));
  });

  it('拒绝缺少关系、错误关系类型、外部关系和越界目标', async () => {
    await asInvalid(parseValid({ omit: [PPTX_PARTS.slideRels] }));
    await asInvalid(
      parseValid({
        slideRelsXml: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../slideLayouts/slideLayout7.xml"/></Relationships>`,
      }),
    );
    await asInvalid(
      parseValid({
        slideRelsXml: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r" Type="https://example.invalid/slideLayout" Target="../slideLayouts/slideLayout7.xml"/></Relationships>`,
      }),
    );
    await asInvalid(
      parseValid({
        layoutRelsXml: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="https://example.invalid/master.xml" TargetMode="External"/></Relationships>`,
      }),
    );
    await asInvalid(
      parseValid({
        slideRelsXml: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../../../../outside.xml"/></Relationships>`,
      }),
    );
    await asInvalid(
      parseValid({
        masterRelsXml: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>`,
      }),
    );
    await expect(
      parseValid({
        slideRelsXml: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdLayout" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout7.xml" TargetMode="Internal"/></Relationships>`,
      }),
    ).resolves.toBeDefined();
  });

  it('单条 XML 超过上限返回 DECK_TEMPLATE_TOO_LARGE', async () => {
    await asTooLarge(
      parseValid({
        overrides: {
          [PPTX_PARTS.presentation]: `<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">${' '.repeat(DECK_TEMPLATE_XML_BYTES_MAX)}</p:presentation>`,
        },
      }),
    );
  });

  it('原始 PPTX 超过 DECK_TEMPLATE_BYTES_MAX 返回 DECK_TEMPLATE_TOO_LARGE', async () => {
    await asTooLarge(parsePptxTemplate('原始体过大.pptx', Buffer.alloc(DECK_TEMPLATE_BYTES_MAX + 1)));
  });

  it('全部部件真实解压总量超过 DECK_TEMPLATE_UNZIPPED_BYTES_MAX 返回 DECK_TEMPLATE_TOO_LARGE', async () => {
    const bytes = makePptx({
      extraParts: [
        {
          name: 'ppt/media/zeros.bin',
          content: Buffer.alloc(DECK_TEMPLATE_UNZIPPED_BYTES_MAX + 1),
        },
      ],
    });
    expect(bytes.length).toBeLessThan(DECK_TEMPLATE_BYTES_MAX);
    await asTooLarge(parsePptxTemplate('真实解压总量过大.pptx', bytes));
  });
});

describe('母版装饰图', () => {
  it('提取背景与直接前景 PNG/JPEG，换算并裁剪到 1280×720，忽略分组图片', async () => {
    const grouped = `<p:grpSp>${pptxPictureXml({ embed: 'png', x: 0, y: 0, cx: 4_000_000, cy: 4_000_000 })}</p:grpSp>`;
    const direct = [
      grouped,
      pptxPictureXml({ embed: 'png', x: 12_192_000, y: 0, cx: 2_000_000, cy: 2_000_000 }),
      pptxPictureXml({ embed: 'jpeg', x: 6_096_000, y: 3_429_000, cx: 3_048_000, cy: 1_714_500 }),
      pptxPictureXml({ embed: 'jpeg', x: 6_096_000, y: 3_429_000, cx: 3_048_000, cy: 1_714_500 }),
    ].join('');
    const parsed = await parseValid({
      media: [
        { id: 'png', bytes: ONE_BY_ONE_PNG },
        { id: 'jpeg', bytes: ONE_BY_ONE_JPEG },
      ],
      masterBackgroundEmbed: 'png',
      masterDecorationsXml: direct,
    });
    expect(parsed.decorations).toEqual([
      expect.objectContaining({ x: 0, y: 0, w: 1280, h: 720, layer: DeckTemplateLayer.Background }),
      expect.objectContaining({ x: 640, y: 360, w: 320, h: 180, layer: DeckTemplateLayer.Foreground }),
    ]);
    expect(parsed.decorations[0]?.dataUrl.startsWith('data:image/png;base64,')).toBe(true);
    expect(parsed.decorations[1]?.dataUrl.startsWith('data:image/jpeg;base64,')).toBe(true);
    expect(parsed.decorations[0]?.dataUrl.length).toBeLessThanOrEqual(DECK_TEMPLATE_IMAGE_DATA_URL_MAX_CHARS);
  });

  it('大面积直接图片标为 background，极小的有效图片跳过', async () => {
    const parsed = await parseValid({
      media: [{ id: 'png', bytes: ONE_BY_ONE_PNG }],
      masterDecorationsXml: [
        pptxPictureXml({ embed: 'png', x: 0, y: 0, cx: 10_000_000, cy: 6_000_000 }),
        pptxPictureXml({ embed: 'png', x: 0, y: 0, cx: 500, cy: 500 }),
      ].join(''),
    });
    expect(parsed.decorations).toHaveLength(1);
    expect(parsed.decorations[0]).toMatchObject({ layer: DeckTemplateLayer.Background });
  });

  it('重复图文去重；普通 slide 页中的图片和关系不会被读取', async () => {
    const repeated = pptxPictureXml({ embed: 'png', x: 1_000_000, y: 1_000_000, cx: 1_000_000, cy: 1_000_000 });
    const parsed = await parseValid({
      media: [{ id: 'png', bytes: ONE_BY_ONE_PNG }],
      masterDecorationsXml: repeated.repeat(10),
      slideRelsXml: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdLayout" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout7.xml"/><Relationship Id="rIdImage" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/not-read.svg"/></Relationships>`,
      extraParts: [{ name: 'ppt/media/not-read.svg', content: '<svg/>' }],
    });
    expect(parsed.decorations).toHaveLength(1);
  });

  it.each([
    ['SVG', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')],
    ['EMF', Buffer.from([1, 0, 0, 0, 108, 0, 0, 0, 0, 0, 0, 0, 0, 0])],
    ['WMF', Buffer.from([0xd7, 0xcd, 0xc6, 0x9a, 0, 0, 0, 0])],
    ['其他格式', Buffer.from('GIF89a-not-supported')],
    ['截断 PNG', ONE_BY_ONE_PNG.subarray(0, 24)],
    [
      '损坏 PNG CRC',
      (() => {
        const bad = Buffer.from(ONE_BY_ONE_PNG);
        bad[40] = (bad[40] ?? 0) ^ 0xff;
        return bad;
      })(),
    ],
    ['缺少 EOI 的 JPEG', ONE_BY_ONE_JPEG.subarray(0, ONE_BY_ONE_JPEG.length - 2)],
  ])('拒绝不支持的或损坏的母版图片：%s', async (_name, bytes) => {
    await asInvalid(
      parseValid({
        media: [{ id: 'bad', bytes }],
        masterBackgroundEmbed: 'bad',
      }),
    );
  });

  it('拒绝断链、外部媒体关系和错误关系类型', async () => {
    await asInvalid(
      parseValid({
        masterBackgroundEmbed: 'missing',
      }),
    );
    await asInvalid(
      parseValid({
        media: [{ id: 'ext', bytes: ONE_BY_ONE_PNG, external: true }],
        masterBackgroundEmbed: 'ext',
      }),
    );
    await asInvalid(
      parseValid({
        media: [
          {
            id: 'notImage',
            bytes: ONE_BY_ONE_PNG,
            relationshipType: 'hyperlink',
          },
        ],
        masterBackgroundEmbed: 'notImage',
      }),
    );
  });

  it('单图、总图和数量超限均返回 DECK_TEMPLATE_TOO_LARGE', async () => {
    await asTooLarge(
      parseValid({
        media: [{ id: 'big', bytes: Buffer.alloc(DECK_TEMPLATE_IMAGE_BYTES_MAX + 1) }],
        masterBackgroundEmbed: 'big',
      }),
    );
    const pictures = Array.from({ length: DECK_TEMPLATE_DECORATIONS_MAX + 1 }, (_, index) =>
      pptxPictureXml({
        embed: 'png',
        x: index * 600_000,
        y: 1_000_000,
        cx: 500_000,
        cy: 500_000,
      }),
    ).join('');
    await asTooLarge(
      parseValid({
        media: [{ id: 'png', bytes: ONE_BY_ONE_PNG }],
        masterDecorationsXml: pictures,
      }),
    );
    const large = paddedPng(400 * 1024);
    await asTooLarge(
      parseValid({
        media: [
          { id: 'one', bytes: large },
          { id: 'two', bytes: large },
          { id: 'three', bytes: large },
        ],
        masterDecorationsXml: [
          pptxPictureXml({ embed: 'one', x: 0, y: 0, cx: 500_000, cy: 500_000 }),
          pptxPictureXml({ embed: 'two', x: 600_000, y: 1_000_000, cx: 500_000, cy: 500_000 }),
          pptxPictureXml({ embed: 'three', x: 1_200_000, y: 1_500_000, cx: 500_000, cy: 500_000 }),
        ].join(''),
      }),
    );
  });

  it('母版图片边长或总像素超限时返回 DECK_TEMPLATE_TOO_LARGE', async () => {
    await asTooLarge(
      parseValid({
        media: [{ id: 'wide', bytes: pngWithSize(DECK_TEMPLATE_IMAGE_MAX_DIMENSION + 1, 1) }],
        masterBackgroundEmbed: 'wide',
      }),
    );
    await asTooLarge(
      parseValid({
        media: [
          {
            id: 'pixels',
            bytes: pngWithSize(DECK_TEMPLATE_IMAGE_MAX_DIMENSION, DECK_TEMPLATE_IMAGE_MAX_DIMENSION),
          },
        ],
        masterBackgroundEmbed: 'pixels',
      }),
    );
    expect(DECK_TEMPLATE_IMAGE_MAX_DIMENSION ** 2).toBeGreaterThan(DECK_TEMPLATE_IMAGE_MAX_PIXELS);
    await asTooLarge(
      parseValid({
        media: [{ id: 'photo', bytes: jpegWithSize(DECK_TEMPLATE_IMAGE_MAX_DIMENSION + 1, 1) }],
        masterBackgroundEmbed: 'photo',
      }),
    );
    await asTooLarge(
      parseValid({
        media: [
          {
            id: 'jpegPixels',
            bytes: jpegWithSize(DECK_TEMPLATE_IMAGE_MAX_DIMENSION, DECK_TEMPLATE_IMAGE_MAX_DIMENSION),
          },
        ],
        masterBackgroundEmbed: 'jpegPixels',
      }),
    );
  });

  it('中央目录低报大小时仍按实际解压量返回 DECK_TEMPLATE_TOO_LARGE', async () => {
    const oversized = Buffer.alloc(DECK_TEMPLATE_IMAGE_BYTES_MAX + 1);
    const parts = pptxParts({
      media: [{ id: 'lying', bytes: oversized }],
      masterBackgroundEmbed: 'lying',
    }).map((part) => (part.name === 'ppt/media/lying.png' ? { ...part, declaredSize: 10 } : part));
    await asTooLarge(parsePptxTemplate('低报大小.pptx', makeZip(parts)));
  });
});
