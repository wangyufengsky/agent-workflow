import { crc32 } from 'node:zlib';
import { makeZip, type ZipPart } from './zip.ts';

const P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PKG = 'http://schemas.openxmlformats.org/package/2006/relationships';
const REL = `http://schemas.openxmlformats.org/officeDocument/2006/relationships`;

export const PPTX_PARTS = {
  presentation: 'ppt/presentation.xml',
  presentationRels: 'ppt/_rels/presentation.xml.rels',
  slide: 'ppt/slides/slide4.xml',
  slideRels: 'ppt/slides/_rels/slide4.xml.rels',
  layout: 'ppt/slideLayouts/slideLayout7.xml',
  layoutRels: 'ppt/slideLayouts/_rels/slideLayout7.xml.rels',
  master: 'ppt/slideMasters/slideMaster3.xml',
  masterRels: 'ppt/slideMasters/_rels/slideMaster3.xml.rels',
  fallbackMaster: 'ppt/slideMasters/slideMaster1.xml',
  fallbackMasterRels: 'ppt/slideMasters/_rels/slideMaster1.xml.rels',
  theme: 'ppt/theme/theme5.xml',
  fallbackTheme: 'ppt/theme/theme1.xml',
} as const;

export type PptxMedia = {
  id: string;
  bytes: Buffer;
  /** Defaults to `../media/<id>.png`. */
  target?: string;
  /** Part path; defaults to `ppt/media/<id>.png`. Ignored for an external relationship without a part. */
  part?: string;
  external?: boolean;
  relationshipType?: string;
};

export type PptxFixtureOptions = {
  slideWidth?: number;
  slideHeight?: number;
  noSlides?: boolean;
  themeXml?: string;
  fallbackThemeXml?: string;
  masterXml?: string;
  fallbackMasterXml?: string;
  presentationXml?: string;
  presentationRelsXml?: string;
  slideRelsXml?: string;
  layoutRelsXml?: string;
  masterRelsXml?: string;
  masterDecorationsXml?: string;
  masterBackgroundEmbed?: string;
  media?: readonly PptxMedia[];
  omit?: readonly string[];
  overrides?: Readonly<Record<string, string | Buffer>>;
  extraParts?: readonly ZipPart[];
};

const xmlAttr = (value: string) => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');

export function pptxPictureXml(options: { embed: string; x: number; y: number; cx: number; cy: number }): string {
  return `<p:pic><p:nvPicPr><p:cNvPr id="1" name="decoration"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="${options.embed}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm><a:off x="${options.x}" y="${options.y}"/><a:ext cx="${options.cx}" cy="${options.cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`;
}

export function pptxBackgroundXml(embed: string): string {
  return `<p:bg><p:bgPr><a:blipFill><a:blip r:embed="${embed}"/><a:stretch><a:fillRect/></a:stretch></a:blipFill><a:effectLst/></p:bgPr></p:bg>`;
}

/** A real PowerPoint-style master: placeholders live under `spTree`, not directly under the master. */
function masterXml(decorations: string, backgroundEmbed?: string): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldMaster xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}">
  <p:cSld>
    ${backgroundEmbed === undefined ? '' : pptxBackgroundXml(backgroundEmbed)}
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
      ${decorations}
    </p:spTree>
  </p:cSld>
  <p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>
  <p:sldLayoutIdLst><p:sldLayoutId id="1" r:id="rIdLayout"/></p:sldLayoutIdLst>
</p:sldMaster>`;
}

export function pptxThemeXml(
  options: {
    dk1?: string;
    lt1?: string;
    dk2?: string;
    lt2?: string;
    accent1?: string;
    accent2?: string;
    minorEa?: string;
    minorLatin?: string;
    majorEa?: string;
    majorLatin?: string;
  } = {},
): string {
  const color = (value: string) => `<a:srgbClr val="${value}"/>`;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<a:theme xmlns:a="${A}" name="Fixture">
  <a:themeElements>
    <a:clrScheme name="Fixture">
      <a:dk1><a:sysClr val="windowText" lastClr="${options.dk1 ?? '123456'}"/></a:dk1>
      <a:lt1><a:sysClr val="window" lastClr="${options.lt1 ?? 'FFFFFF'}"/></a:lt1>
      <a:dk2>${color(options.dk2 ?? '222222')}</a:dk2>
      <a:lt2>${color(options.lt2 ?? 'F2F2F2')}</a:lt2>
      <a:accent1>${color(options.accent1 ?? '2F6CDE')}</a:accent1>
      <a:accent2>${color(options.accent2 ?? '4472C4')}</a:accent2>
      <a:accent3>${color('ED7D31')}</a:accent3>
      <a:accent4>${color('A5A5A5')}</a:accent4>
      <a:accent5>${color('5B9BD5')}</a:accent5>
      <a:accent6>${color('70AD47')}</a:accent6>
    </a:clrScheme>
    <a:fontScheme name="Fixture">
      <a:majorFont>
        <a:latin typeface="${xmlAttr(options.majorLatin ?? 'Calibri Light')}"/>
        <a:ea typeface="${xmlAttr(options.majorEa ?? '')}"/>
      </a:majorFont>
      <a:minorFont>
        <a:latin typeface="${xmlAttr(options.minorLatin ?? 'Aptos')}"/>
        <a:ea typeface="${xmlAttr(options.minorEa ?? '')}"/>
      </a:minorFont>
    </a:fontScheme>
  </a:themeElements>
</a:theme>`;
}

function relationshipXml(id: string, type: string, target: string, external = false): string {
  return `<Relationship Id="${id}" Type="${REL}/${type}" Target="${xmlAttr(target)}"${external ? ' TargetMode="External"' : ''}/>`;
}

function relationshipsXml(items: readonly string[]): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${PKG}">${items.join('')}</Relationships>`;
}

export const ONE_BY_ONE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

export const ONE_BY_ONE_JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABBQJ//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPwF//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAgEBPwF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAGPwJ//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPyF//9oADAMBAAIAAwAAABD/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAEDAQE/EH//xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAECAQE/EH//xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAE/EH//2Q==',
  'base64',
);

/** A structurally valid PNG padded with a `tEXt` chunk to an exact byte size. */
export function paddedPng(targetBytes: number): Buffer {
  if (targetBytes < ONE_BY_ONE_PNG.length + 13) throw new Error('PNG target is too small');
  const dataLength = targetBytes - ONE_BY_ONE_PNG.length - 12;
  const keyword = Buffer.from('Comment\0', 'ascii');
  const data = Buffer.alloc(dataLength, 0x41);
  keyword.copy(data);
  const type = Buffer.from('tEXt', 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([type, data])) >>> 0);
  const chunk = Buffer.concat([length, type, data, crc]);
  return Buffer.concat([
    ONE_BY_ONE_PNG.subarray(0, ONE_BY_ONE_PNG.length - 12),
    chunk,
    ONE_BY_ONE_PNG.subarray(ONE_BY_ONE_PNG.length - 12),
  ]);
}

export function pptxParts(options: PptxFixtureOptions = {}): ZipPart[] {
  const width = options.slideWidth ?? 12_192_000;
  const height = options.slideHeight ?? 6_858_000;
  const media = options.media ?? [];
  const mediaRels = media.map((item) =>
    relationshipXml(
      item.id,
      item.relationshipType ?? 'image',
      item.external
        ? (item.target ?? `https://example.invalid/${item.id}.png`)
        : (item.target ?? `../media/${item.id}.png`),
      item.external,
    ),
  );
  const presentation =
    options.presentationXml ??
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}">
  <p:sldMasterIdLst>
    <p:sldMasterId id="2147483648" r:id="rIdMasterFallback"/>
    <p:sldMasterId id="2147483649" r:id="rIdMasterSelected"/>
  </p:sldMasterIdLst>
  ${options.noSlides === true ? '' : '<p:sldIdLst><p:sldId id="256" r:id="rIdSlide"/></p:sldIdLst>'}
  <p:sldSz cx="${width}" cy="${height}"/>
  <p:notesSz cx="6858000" cy="9144000"/>
</p:presentation>`;
  const presentationRels =
    options.presentationRelsXml ??
    relationshipsXml([
      relationshipXml('rIdSlide', 'slide', 'slides/slide4.xml'),
      relationshipXml('rIdMasterFallback', 'slideMaster', 'slideMasters/slideMaster1.xml'),
      relationshipXml('rIdMasterSelected', 'slideMaster', 'slideMasters/slideMaster3.xml'),
    ]);
  const selectedMaster =
    options.masterXml ?? masterXml(options.masterDecorationsXml ?? '', options.masterBackgroundEmbed);
  const fallbackMaster = options.fallbackMasterXml ?? masterXml('');
  const slide = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld></p:sld>`;
  const layout = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldLayout xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}" type="blank"><p:cSld name="空白"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld></p:sldLayout>`;
  const slideRels =
    options.slideRelsXml ??
    relationshipsXml([relationshipXml('rIdLayout', 'slideLayout', '../slideLayouts/slideLayout7.xml')]);
  const layoutRels =
    options.layoutRelsXml ??
    relationshipsXml([relationshipXml('rIdMaster', 'slideMaster', '../slideMasters/slideMaster3.xml')]);
  const masterRels =
    options.masterRelsXml ??
    relationshipsXml([
      relationshipXml('rIdTheme', 'theme', '../theme/theme5.xml'),
      relationshipXml('rIdLayout', 'slideLayout', '../slideLayouts/slideLayout7.xml'),
      ...mediaRels,
    ]);
  const fallbackMasterRels = relationshipsXml([relationshipXml('rIdTheme', 'theme', '../theme/theme1.xml')]);

  const parts: ZipPart[] = [
    {
      name: '[Content_Types].xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/></Types>`,
    },
    {
      name: '_rels/.rels',
      content: relationshipsXml([relationshipXml('rId1', 'officeDocument', 'ppt/presentation.xml')]),
    },
    { name: PPTX_PARTS.presentation, content: presentation },
    { name: PPTX_PARTS.presentationRels, content: presentationRels },
    { name: PPTX_PARTS.slide, content: slide },
    { name: PPTX_PARTS.slideRels, content: slideRels },
    { name: PPTX_PARTS.layout, content: layout },
    { name: PPTX_PARTS.layoutRels, content: layoutRels },
    { name: PPTX_PARTS.master, content: selectedMaster },
    { name: PPTX_PARTS.masterRels, content: masterRels },
    { name: PPTX_PARTS.fallbackMaster, content: fallbackMaster },
    { name: PPTX_PARTS.fallbackMasterRels, content: fallbackMasterRels },
    {
      name: PPTX_PARTS.theme,
      content: options.themeXml ?? pptxThemeXml(),
    },
    {
      name: PPTX_PARTS.fallbackTheme,
      content: options.fallbackThemeXml ?? pptxThemeXml({ accent1: 'AA0000', minorLatin: 'Fallback Font' }),
    },
    ...media.flatMap((item): ZipPart[] =>
      item.external === true ? [] : [{ name: item.part ?? `ppt/media/${item.id}.png`, content: item.bytes }],
    ),
    ...(options.extraParts ?? []),
  ];
  const omitted = new Set(options.omit ?? []);
  const overrides = options.overrides ?? {};
  return parts
    .filter((part) => !omitted.has(part.name))
    .map((part) =>
      Object.hasOwn(overrides, part.name) ? { ...part, content: overrides[part.name] as string | Buffer } : part,
    );
}

export function makePptx(options: PptxFixtureOptions = {}): Buffer {
  return makeZip(pptxParts(options));
}
