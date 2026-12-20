import { deflateSync } from 'node:zlib';
import { DeckTemplateRole, ErrorCode } from '@aw/shared';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { contrastRatio } from './pptx-xml.ts';
import { parsePptxTemplate } from './template-parser.ts';

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const byte of buf) {
    c ^= byte;
    for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 4, 'ascii');
  const body = Buffer.concat([head.subarray(4), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([head, data, crc]);
}

/** Creates a minimal valid 8-bit PNG (RGB or RGBA) for testing image inspection and 4:3 aspect handling. */
function makePng(
  width: number,
  height: number,
  colorType: 2 | 6,
  pixel: (x: number, y: number) => [number, number, number, number],
): Buffer {
  const bpp = colorType === 6 ? 4 : 3;
  const rows: Buffer[] = [];
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width * bpp);
    row[0] = 0;
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = pixel(x, y);
      const off = 1 + x * bpp;
      row[off] = r;
      row[off + 1] = g;
      row[off + 2] = b;
      if (bpp === 4) row[off + 3] = a;
    }
    rows.push(row);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(Buffer.concat(rows))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Builds a realistic 4-role enterprise `.pptx` with vector chrome, theme colours, footer bar, and Ending slide. */
async function buildFourRolePptx(): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    'ppt/presentation.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:sldIdLst>
    <p:sldId id="256" r:id="rId1"/>
    <p:sldId id="257" r:id="rId2"/>
    <p:sldId id="258" r:id="rId3"/>
    <p:sldId id="259" r:id="rId4"/>
  </p:sldIdLst>
  <p:sldSz cx="12192000" cy="6858000" type="screen16x9"/>
</p:presentation>`,
  );
  zip.file(
    'ppt/_rels/presentation.xml.rels',
    `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide3.xml"/>
  <Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide4.xml"/>
</Relationships>`,
  );
  zip.file(
    'ppt/theme/theme1.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <a:themeElements>
    <a:clrScheme name="CorporateBlue">
      <a:dk1><a:srgbClr val="17233C"/></a:dk1>
      <a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>
      <a:dk2><a:srgbClr val="0F294A"/></a:dk2>
      <a:lt2><a:srgbClr val="F2F6FB"/></a:lt2>
      <a:accent1><a:srgbClr val="00529B"/></a:accent1>
      <a:accent2><a:srgbClr val="D9261C"/></a:accent2>
    </a:clrScheme>
  </a:themeElements>
</a:theme>`,
  );
  zip.file(
    'ppt/slideMasters/slideMaster1.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<p:sldMaster xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld>
    <p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></p:bgPr></p:bg>
    <p:spTree>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="10" name="FooterBar"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr>
          <a:xfrm><a:off x="0" y="6286500"/><a:ext cx="12192000" cy="571500"/></a:xfrm>
          <a:prstGeom prst="rect"/>
          <a:solidFill><a:srgbClr val="00529B"/></a:solidFill>
        </p:spPr>
        <p:txBody><a:p><a:r><a:rPr sz="1400"><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:rPr><a:t>ACME CORP</a:t></a:r></a:p></p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:sldMaster>`,
  );
  zip.file(
    'ppt/slideMasters/_rels/slideMaster1.xml.rels',
    `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>`,
  );

  // Layouts: 1=Cover, 2=Section (dark navy), 3=Content, 4=Ending (dark closing)
  const layoutRel = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>
</Relationships>`;

  zip.file(
    'ppt/slideLayouts/slideLayout1.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<p:sldLayout type="title" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld name="首页封面">
    <p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></p:bgPr></p:bg>
    <p:spTree>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="20" name="TopBanner"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr>
          <a:xfrm><a:off x="0" y="0"/><a:ext cx="12192000" cy="952500"/></a:xfrm>
          <a:prstGeom prst="rect"/>
          <a:solidFill><a:srgbClr val="00529B"/></a:solidFill>
        </p:spPr>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:sldLayout>`,
  );
  zip.file('ppt/slideLayouts/_rels/slideLayout1.xml.rels', layoutRel);

  zip.file(
    'ppt/slideLayouts/slideLayout2.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<p:sldLayout type="secHead" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld name="章节页">
    <p:bg><p:bgPr><a:gradFill><a:gsLst><a:gs pos="0"><a:srgbClr val="003A70"/></a:gs><a:gs pos="100000"><a:srgbClr val="00529B"/></a:gs></a:gsLst><a:lin ang="0"/></a:gradFill></p:bgPr></p:bg>
    <p:spTree/>
  </p:cSld>
</p:sldLayout>`,
  );
  zip.file('ppt/slideLayouts/_rels/slideLayout2.xml.rels', layoutRel);

  zip.file(
    'ppt/slideLayouts/slideLayout3.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<p:sldLayout type="obj" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld name="标题和内容"><p:spTree/></p:cSld>
</p:sldLayout>`,
  );
  zip.file('ppt/slideLayouts/_rels/slideLayout3.xml.rels', layoutRel);

  zip.file(
    'ppt/slideLayouts/slideLayout4.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<p:sldLayout type="blank" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld name="致谢尾页">
    <p:bg><p:bgPr><a:solidFill><a:srgbClr val="0B2545"/></a:solidFill></p:bgPr></p:bg>
    <p:spTree/>
  </p:cSld>
</p:sldLayout>`,
  );
  zip.file('ppt/slideLayouts/_rels/slideLayout4.xml.rels', layoutRel);

  const slideRel = (n: number) => `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout${n}.xml"/>
</Relationships>`;

  zip.file(
    'ppt/slides/slide1.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="ctrTitle"/></p:nvPr></p:nvSpPr>
      <p:spPr><a:xfrm><a:off x="952500" y="2000250"/><a:ext cx="9525000" cy="1762125"/></a:xfrm></p:spPr>
      <p:txBody><a:p><a:r><a:rPr sz="4500"><a:solidFill><a:srgbClr val="17233C"/></a:solidFill></a:rPr><a:t>示例业务汇报标题</a:t></a:r></a:p></p:txBody>
    </p:sp>
  </p:spTree></p:cSld>
</p:sld>`,
  );
  zip.file('ppt/slides/_rels/slide1.xml.rels', slideRel(1));

  zip.file(
    'ppt/slides/slide2.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="3" name="SectionTitle"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
      <p:spPr><a:xfrm><a:off x="952500" y="914400"/><a:ext cx="8572500" cy="1714500"/></a:xfrm></p:spPr>
      <p:txBody><a:p><a:r><a:rPr sz="4400"><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:rPr><a:t>第一部分</a:t></a:r></a:p></p:txBody>
    </p:sp>
  </p:spTree></p:cSld>
</p:sld>`,
  );
  zip.file('ppt/slides/_rels/slide2.xml.rels', slideRel(2));

  zip.file(
    'ppt/slides/slide3.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="4" name="ContentTitle"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
      <p:spPr><a:xfrm><a:off x="838200" y="609600"/><a:ext cx="10515600" cy="1066800"/></a:xfrm></p:spPr>
      <p:txBody><a:p><a:r><a:rPr sz="3300"><a:solidFill><a:srgbClr val="17233C"/></a:solidFill></a:rPr><a:t>正文讲解示例页</a:t></a:r></a:p></p:txBody>
    </p:sp>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="5" name="Body"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>
      <p:spPr><a:xfrm><a:off x="838200" y="1905000"/><a:ext cx="10515600" cy="3900000"/></a:xfrm></p:spPr>
      <p:txBody><a:p><a:r><a:rPr sz="2200"/><a:t>业务样稿里的秘密正文不应出现在模板素材里</a:t></a:r></a:p></p:txBody>
    </p:sp>
  </p:spTree></p:cSld>
</p:sld>`,
  );
  zip.file('ppt/slides/_rels/slide3.xml.rels', slideRel(3));

  zip.file(
    'ppt/slides/slide4.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="6" name="Thanks"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
      <p:spPr><a:xfrm><a:off x="1905000" y="2400000"/><a:ext cx="8382000" cy="1400000"/></a:xfrm></p:spPr>
      <p:txBody><a:p><a:pPr algn="ctr"/><a:r><a:rPr sz="4800"><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:rPr><a:t>感谢聆听 · Q&amp;A</a:t></a:r></a:p></p:txBody>
    </p:sp>
  </p:spTree></p:cSld>
</p:sld>`,
  );
  zip.file('ppt/slides/_rels/slide4.xml.rels', slideRel(4));

  return zip.generateAsync({ type: 'nodebuffer' });
}

describe('parsePptxTemplate', () => {
  it('自动解析四类页面角色（首页/章节/正文/尾页）、配色、安全区并剥离样稿业务正文', async () => {
    const buf = await buildFourRolePptx();
    const parsed = await parsePptxTemplate(buf, '企业汇报模板.pptx');
    const { result, assets } = parsed;

    expect(result.suggestedName).toBe('企业汇报模板');
    expect(result.assignments.cover).toBeTruthy();
    expect(result.assignments.section).toBeTruthy();
    expect(result.assignments.content).toBeTruthy();
    expect(result.assignments.ending).toBeTruthy();

    const byId = new Map(result.candidates.map((c) => [c.id, c]));
    const cover = byId.get(result.assignments.cover);
    const section = byId.get(result.assignments.section);
    const content = byId.get(result.assignments.content);
    const ending = byId.get(result.assignments.ending ?? '');

    expect(cover?.detectedRole).toBe(DeckTemplateRole.Cover);
    expect(section?.detectedRole).toBe(DeckTemplateRole.Section);
    expect(content?.detectedRole).toBe(DeckTemplateRole.Content);
    expect(ending?.detectedRole).toBe(DeckTemplateRole.Ending);

    // Theme blue extracted and all palette pairs satisfy WCAG >= 4.5:1 contrast.
    expect(result.palette.accent).toBe('#00529b');
    expect(contrastRatio(result.palette.ink, result.palette.bg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(result.palette.sub, result.palette.bg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(result.palette.onFill, result.palette.fill)).toBeGreaterThanOrEqual(4.5);

    // Dark section and ending pages automatically resolve readable light ink and inherit slide title geometry.
    expect(section?.roleSpec.ink).toBe('#ffffff');
    expect(ending?.roleSpec.ink).toBe('#ffffff');
    expect(cover?.roleSpec.titleBox).toBeDefined();
    expect(section?.roleSpec.titleBox?.w).toBeLessThanOrEqual(920);
    expect(ending?.roleSpec.align).toBe('center');

    // Bottom footer bar (y=660..720) automatically pushes content safe frame bottom above y=640.
    expect((content?.roleSpec.frame.y ?? 0) + (content?.roleSpec.frame.h ?? 720)).toBeLessThanOrEqual(640);

    // Sample business text must be stripped from chrome assets while keeping master brand slogan.
    const contentSvg = assets.get(result.assignments.content)?.bytes.toString('utf8') ?? '';
    expect(contentSvg).not.toContain('秘密正文');
    expect(contentSvg).toContain('ACME CORP');
  });

  it('将 4:3 透明 Logo 叠加图按比例适配到 16:9 画布而不横向拉扁', async () => {
    const bgPng = makePng(64, 48, 2, () => [0, 74, 153, 255]);
    const logoPng = makePng(64, 48, 6, (x, y) => (y >= 42 && x >= 4 && x <= 20 ? [255, 255, 255, 255] : [0, 0, 0, 0]));
    const zip = new JSZip();
    zip.file(
      'ppt/presentation.xml',
      `<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:sldSz cx="12192000" cy="6858000"/></p:presentation>`,
    );
    zip.file('ppt/media/section-bg.png', bgPng);
    zip.file('ppt/media/section-logo.png', logoPng);
    zip.file(
      'ppt/slideLayouts/slideLayout1.xml',
      `<?xml version="1.0"?>
<p:sldLayout type="secHead" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:cSld name="章节页">
    <p:spTree>
      <p:pic>
        <p:nvPicPr><p:cNvPr id="1" name="bg"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>
        <p:blipFill><a:blip r:embed="rId1"/></p:blipFill>
        <p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="12192000" cy="6858000"/></a:xfrm></p:spPr>
      </p:pic>
      <p:pic>
        <p:nvPicPr><p:cNvPr id="2" name="logo"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>
        <p:blipFill><a:blip r:embed="rId2"/></p:blipFill>
        <p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="12192000" cy="6858000"/></a:xfrm></p:spPr>
      </p:pic>
    </p:spTree>
  </p:cSld>
</p:sldLayout>`,
    );
    zip.file(
      'ppt/slideLayouts/_rels/slideLayout1.xml.rels',
      `<?xml version="1.0"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/section-bg.png"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/section-logo.png"/>
</Relationships>`,
    );

    const parsed = await parsePptxTemplate(await zip.generateAsync({ type: 'nodebuffer' }), 'bank.potx');
    const sectionSvg = parsed.assets.get(parsed.result.assignments.section)?.bytes.toString('utf8') ?? '';
    expect(sectionSvg).toContain('preserveAspectRatio="xMidYMid slice"');
    expect(sectionSvg).toContain('preserveAspectRatio="xMinYMax meet"');
    expect(parsed.result.assignments.ending).toBeNull();
  });

  it('拒绝空文件、损坏 ZIP 或缺少 presentation.xml 的文件', async () => {
    await expect(parsePptxTemplate(Buffer.alloc(0), 'empty.pptx')).rejects.toMatchObject({
      code: ErrorCode.DeckTemplateInvalid,
    });
    await expect(parsePptxTemplate(Buffer.from('not a zip'), 'bad.pptx')).rejects.toMatchObject({
      code: ErrorCode.DeckTemplateInvalid,
    });
    const nonPptZip = new JSZip();
    nonPptZip.file('hello.txt', 'world');
    await expect(
      parsePptxTemplate(await nonPptZip.generateAsync({ type: 'nodebuffer' }), 'plain.zip'),
    ).rejects.toMatchObject({ code: ErrorCode.DeckTemplateInvalid });
  });

  it('超过 40 页的演示文稿仍保留最后一页尾页与未使用的母版版式', async () => {
    const zip = new JSZip();
    const total = 45;
    const sldIds = Array.from({ length: total }, (_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 1}"/>`).join('');
    const rels = Array.from(
      { length: total },
      (_, i) =>
        `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${i + 1}.xml"/>`,
    ).join('');
    zip.file(
      'ppt/presentation.xml',
      `<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst>${sldIds}</p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>`,
    );
    zip.file(
      'ppt/_rels/presentation.xml.rels',
      `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels}</Relationships>`,
    );
    zip.file(
      'ppt/slideLayouts/slideLayout1.xml',
      `<?xml version="1.0"?><p:sldLayout type="obj" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld name="正文版式"><p:spTree/></p:cSld></p:sldLayout>`,
    );
    zip.file(
      'ppt/slideLayouts/slideLayout2.xml',
      `<?xml version="1.0"?><p:sldLayout type="secHead" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld name="未使用的章节版式"><p:bg><p:bgPr><a:solidFill><a:srgbClr val="003A70"/></a:solidFill></p:bgPr></p:bg><p:spTree/></p:cSld></p:sldLayout>`,
    );
    const bodyRel = `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>`;
    for (let i = 1; i <= total; i++) {
      const text = i === total ? '感谢聆听 · Q&amp;A' : `正文第 ${i} 页`;
      zip.file(
        `ppt/slides/slide${i}.xml`,
        `<?xml version="1.0"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="T"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="838200" y="609600"/><a:ext cx="10515600" cy="1066800"/></a:xfrm></p:spPr><p:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
      );
      zip.file(`ppt/slides/_rels/slide${i}.xml.rels`, bodyRel);
    }

    const parsed = await parsePptxTemplate(await zip.generateAsync({ type: 'nodebuffer' }), 'big.pptx');
    const ids = parsed.result.candidates.map((c) => c.id);
    expect(ids).toContain('slide-45');
    expect(ids).toContain('layout-2');
    expect(parsed.result.assignments.ending).toBe('slide-45');
    expect(parsed.result.assignments.section).toBe('layout-2');
  });

  it('同版式同底色但页面级装饰不同的中间页不会被误去重', async () => {
    const zip = new JSZip();
    zip.file(
      'ppt/presentation.xml',
      `<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/><p:sldId id="258" r:id="rId3"/><p:sldId id="259" r:id="rId4"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>`,
    );
    zip.file(
      'ppt/_rels/presentation.xml.rels',
      `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide3.xml"/><Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide4.xml"/></Relationships>`,
    );
    zip.file(
      'ppt/slideLayouts/slideLayout1.xml',
      `<?xml version="1.0"?><p:sldLayout type="obj" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld name="通用"><p:spTree/></p:cSld></p:sldLayout>`,
    );
    const rel = `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>`;
    const slideWithBar = (barColor: string) =>
      `<?xml version="1.0"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="9" name="Bar"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="12192000" cy="500000"/></a:xfrm><a:prstGeom prst="rect"/><a:solidFill><a:srgbClr val="${barColor}"/></a:solidFill></p:spPr></p:sp></p:spTree></p:cSld></p:sld>`;
    zip.file('ppt/slides/slide1.xml', slideWithBar('00529B'));
    zip.file('ppt/slides/slide2.xml', slideWithBar('00529B'));
    zip.file('ppt/slides/slide3.xml', slideWithBar('D9261C'));
    zip.file('ppt/slides/slide4.xml', slideWithBar('00529B'));
    for (let i = 1; i <= 4; i++) zip.file(`ppt/slides/_rels/slide${i}.xml.rels`, rel);

    const parsed = await parsePptxTemplate(await zip.generateAsync({ type: 'nodebuffer' }), 'multi-chrome.pptx');
    const ids = parsed.result.candidates.map((c) => c.id);
    expect(ids).toContain('slide-2');
    expect(ids).toContain('slide-3');
  });

  it('4:3 透明封面通栏横幅铺满宽度、居中标题与窄副标题同轴对齐、单段红字不染红正文墨色（#300）', async () => {
    // 4:3 transparent cover PNG with a full-width top banner and a thin left vertical stripe.
    const coverPng = makePng(64, 48, 6, (x, y) => {
      if (y >= 2 && y <= 7 && x >= 2 && x <= 61) return [0, 82, 155, 255];
      if (x === 2 && y >= 12 && y <= 38) return [0, 45, 98, 255];
      return [0, 0, 0, 0];
    });
    const zip = new JSZip();
    zip.file(
      'ppt/presentation.xml',
      `<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst><p:sldSz cx="9144000" cy="6858000" type="screen4x3"/></p:presentation>`,
    );
    zip.file(
      'ppt/_rels/presentation.xml.rels',
      `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/></Relationships>`,
    );
    zip.file('ppt/media/Cover.PNG', coverPng);
    zip.file(
      'ppt/slideLayouts/slideLayout1.xml',
      `<?xml version="1.0"?><p:sldLayout type="title" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:cSld name="封面"><p:spTree><p:pic><p:nvPicPr><p:cNvPr id="1" name="cover"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId1"/></p:blipFill><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="9144000" cy="6858000"/></a:xfrm></p:spPr></p:pic></p:spTree></p:cSld></p:sldLayout>`,
    );
    zip.file(
      'ppt/slideLayouts/_rels/slideLayout1.xml.rels',
      `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="..\\media\\cover.png"/></Relationships>`,
    );
    zip.file(
      'ppt/slideLayouts/slideLayout2.xml',
      `<?xml version="1.0"?><p:sldLayout type="obj" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld name="正文"><p:spTree/></p:cSld></p:sldLayout>`,
    );
    zip.file(
      'ppt/slides/slide1.xml',
      `<?xml version="1.0"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>
        <p:sp><p:nvSpPr><p:cNvPr id="2" name="T"/><p:cNvSpPr/><p:nvPr><p:ph type="ctrTitle"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="600000" y="1800000"/><a:ext cx="7800000" cy="1400000"/></a:xfrm></p:spPr><p:txBody><a:p><a:pPr algn="ctr"/><a:r><a:rPr sz="4200"/><a:t>任务分配优化改动复盘汇报</a:t></a:r><a:r><a:rPr sz="4200"><a:solidFill><a:srgbClr val="C00000"/></a:solidFill></a:rPr><a:t>重点</a:t></a:r></a:p></p:txBody></p:sp>
        <p:sp><p:nvSpPr><p:cNvPr id="3" name="S"/><p:cNvSpPr/><p:nvPr><p:ph type="subTitle"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="500000" y="3600000"/><a:ext cx="3600000" cy="700000"/></a:xfrm></p:spPr><p:txBody><a:p><a:r><a:rPr sz="2200"/><a:t>汇报人</a:t></a:r></a:p></p:txBody></p:sp>
      </p:spTree></p:cSld></p:sld>`,
    );
    zip.file(
      'ppt/slides/_rels/slide1.xml.rels',
      `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>`,
    );
    zip.file(
      'ppt/slides/slide2.xml',
      `<?xml version="1.0"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>
        <p:sp><p:nvSpPr><p:cNvPr id="4" name="T"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="600000" y="400000"/><a:ext cx="7800000" cy="900000"/></a:xfrm></p:spPr><p:txBody><a:p><a:r><a:rPr sz="3200"><a:solidFill><a:srgbClr val="C00000"/></a:solidFill></a:rPr><a:t>红色标题不应染红正文</a:t></a:r></a:p></p:txBody></p:sp>
        <p:sp><p:nvSpPr><p:cNvPr id="5" name="B"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="600000" y="1500000"/><a:ext cx="7800000" cy="4000000"/></a:xfrm></p:spPr><p:txBody><a:p><a:r><a:rPr sz="2000"/><a:t>正常正文内容</a:t></a:r></a:p></p:txBody></p:sp>
      </p:spTree></p:cSld></p:sld>`,
    );
    zip.file(
      'ppt/slides/_rels/slide2.xml.rels',
      `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout2.xml"/></Relationships>`,
    );

    const parsed = await parsePptxTemplate(await zip.generateAsync({ type: 'nodebuffer' }), 'bank-4x3.pptx');
    const byId = new Map(parsed.result.candidates.map((c) => [c.id, c]));
    const cover = byId.get(parsed.result.assignments.cover);
    const content = byId.get(parsed.result.assignments.content);
    const coverSvg = parsed.assets.get(parsed.result.assignments.cover)?.bytes.toString('utf8') ?? '';

    // 4:3 transparent cover banner must fill 100% width anchored to top (not shrink to 75% via meet).
    expect(coverSvg).toContain('preserveAspectRatio="xMidYMin slice"');
    expect(coverSvg).not.toContain('xMinYMax meet');

    // Centered cover title & subtitle must share the exact same horizontal bounds and clear the left vertical stripe.
    expect(cover?.roleSpec.align).toBe('center');
    expect(cover?.roleSpec.titleBox).toBeDefined();
    expect(cover?.roleSpec.subtitleBox).toBeDefined();
    expect(cover?.roleSpec.titleBox?.x).toBeGreaterThanOrEqual(100);
    expect(cover?.roleSpec.subtitleBox?.x).toBe(cover?.roleSpec.titleBox?.x);
    expect(cover?.roleSpec.subtitleBox?.w).toBe(cover?.roleSpec.titleBox?.w);
    expect(cover?.roleSpec.subtitleBox?.y).toBeGreaterThanOrEqual(
      (cover?.roleSpec.titleBox?.y ?? 0) + (cover?.roleSpec.titleBox?.h ?? 0) + 20,
    );

    // Saturated crimson title/highlight must never turn body ink crimson red.
    expect(parsed.result.palette.ink).not.toBe('#c00000');
    expect(content?.roleSpec.ink).not.toBe('#c00000');
  });

  it('保留嵌套组、fillRef、blipFill+srcRect、AlternateContent、连接线与示例页带字底栏（#300）', async () => {
    const stripPng = makePng(64, 16, 2, () => [200, 22, 29, 255]);
    const zip = new JSZip();
    zip.file(
      'ppt/presentation.xml',
      `<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>`,
    );
    zip.file(
      'ppt/_rels/presentation.xml.rels',
      `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>`,
    );
    zip.file('ppt/media/strip.png', stripPng);
    zip.file(
      'ppt/slideLayouts/slideLayout1.xml',
      `<?xml version="1.0"?><p:sldLayout type="obj" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:cSld name="正文"><p:spTree>
        <p:grpSp>
          <p:grpSpPr><a:xfrm><a:off x="0" y="6172200"/><a:ext cx="12192000" cy="685800"/><a:chOff x="0" y="0"/><a:chExt cx="1000" cy="100"/></a:xfrm></p:grpSpPr>
          <p:grpSp>
            <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="800" cy="100"/><a:chOff x="0" y="0"/><a:chExt cx="800" cy="100"/></a:xfrm></p:grpSpPr>
            <p:sp>
              <p:nvSpPr><p:cNvPr id="11" name="NestedFooter"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
              <p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="800" cy="100"/></a:xfrm><a:prstGeom prst="rect"/></p:spPr>
              <p:style><a:fillRef idx="1"><a:schemeClr val="accent1"/></a:fillRef></p:style>
            </p:sp>
          </p:grpSp>
          <p:sp>
            <p:nvSpPr><p:cNvPr id="12" name="CroppedRight"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
            <p:spPr><a:xfrm><a:off x="800" y="0"/><a:ext cx="200" cy="100"/></a:xfrm><a:prstGeom prst="rect"/><a:blipFill><a:blip r:embed="rId1"/><a:srcRect l="25000" t="0" r="0" b="0"/></a:blipFill></p:spPr>
          </p:sp>
        </p:grpSp>
        <mc:AlternateContent><mc:Fallback><p:cxnSp><p:nvCxnSpPr><p:cNvPr id="13" name="Rule"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr><p:spPr><a:xfrm><a:off x="0" y="6100000"/><a:ext cx="12192000" cy="0"/></a:xfrm><a:ln w="19050"><a:solidFill><a:srgbClr val="00529B"/></a:solidFill></a:ln></p:spPr></p:cxnSp></mc:Fallback></mc:AlternateContent>
      </p:spTree></p:cSld></p:sldLayout>`,
    );
    zip.file(
      'ppt/slideLayouts/_rels/slideLayout1.xml.rels',
      `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/strip.png"/></Relationships>`,
    );
    zip.file(
      'ppt/slides/slide1.xml',
      `<?xml version="1.0"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>
        <p:sp><p:nvSpPr><p:cNvPr id="20" name="SampleBrandFooter"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="6286500"/><a:ext cx="12192000" cy="571500"/></a:xfrm><a:prstGeom prst="rect"/><a:solidFill><a:srgbClr val="003A70"/></a:solidFill></p:spPr><p:txBody><a:p><a:r><a:rPr sz="1400"><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:rPr><a:t>浦发银行 SPD BANK</a:t></a:r></a:p></p:txBody></p:sp>
      </p:spTree></p:cSld></p:sld>`,
    );
    zip.file(
      'ppt/slides/_rels/slide1.xml.rels',
      `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>`,
    );

    const parsed = await parsePptxTemplate(await zip.generateAsync({ type: 'nodebuffer' }), 'footer-rich.pptx');
    const slide1Svg = parsed.assets.get('slide-1')?.bytes.toString('utf8') ?? '';
    const slide1 = parsed.result.candidates.find((c) => c.id === 'slide-1');

    expect(slide1Svg).toContain('fill="#00529b"'); // nested grpSp + style/fillRef
    expect(slide1Svg).toContain('<clipPath'); // spPr/blipFill + srcRect
    expect(slide1Svg).toContain('<line '); // mc:AlternateContent -> cxnSp
    expect(slide1Svg).toContain('浦发银行 SPD BANK'); // sample slide bottom edge bar not stripped by contentShapeIds
    expect((slide1?.roleSpec.frame.y ?? 0) + (slide1?.roleSpec.frame.h ?? 720)).toBeLessThanOrEqual(630);
  });

  it('无文本占位符的满幅尾页底图自动标记 staticVisual 且避开右侧异色色块，版式无填充致谢文字不焊进底图（#300）', async () => {
    // 4:3 opaque ending slide PNG: navy left 80%, crimson red right 20% (with baked-in artwork).
    const endingPng = makePng(80, 60, 2, (x) => (x >= 64 ? [200, 22, 29, 255] : [0, 63, 132, 255]));
    const zip = new JSZip();
    zip.file(
      'ppt/presentation.xml',
      `<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>`,
    );
    zip.file(
      'ppt/_rels/presentation.xml.rels',
      `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/></Relationships>`,
    );
    zip.file('ppt/media/ending.png', endingPng);
    zip.file(
      'ppt/slideLayouts/slideLayout1.xml',
      `<?xml version="1.0"?><p:sldLayout type="obj" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld name="正文"><p:spTree/></p:cSld></p:sldLayout>`,
    );
    zip.file(
      'ppt/slideLayouts/slideLayout2.xml',
      `<?xml version="1.0"?><p:sldLayout type="blank" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:cSld name="尾页封底"><p:spTree>
        <p:pic><p:nvPicPr><p:cNvPr id="1" name="endbg"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId1"/></p:blipFill><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="12192000" cy="6858000"/></a:xfrm></p:spPr></p:pic>
      </p:spTree></p:cSld></p:sldLayout>`,
    );
    zip.file(
      'ppt/slideLayouts/_rels/slideLayout2.xml.rels',
      `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/ending.png"/></Relationships>`,
    );
    zip.file(
      'ppt/slideLayouts/slideLayout3.xml',
      `<?xml version="1.0"?><p:sldLayout type="blank" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld name="文字尾页"><p:bg><p:bgPr><a:solidFill><a:srgbClr val="003F84"/></a:solidFill></p:bgPr></p:bg><p:spTree>
        <p:sp><p:nvSpPr><p:cNvPr id="9" name="StaticThanks"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="1200000" y="2400000"/><a:ext cx="7000000" cy="1200000"/></a:xfrm></p:spPr><p:txBody><a:p><a:r><a:rPr sz="4800"><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:rPr><a:t>感谢聆听</a:t></a:r></a:p></p:txBody></p:sp>
      </p:spTree></p:cSld></p:sldLayout>`,
    );
    zip.file(
      'ppt/slides/slide1.xml',
      `<?xml version="1.0"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree/></p:cSld></p:sld>`,
    );
    zip.file(
      'ppt/slides/_rels/slide1.xml.rels',
      `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>`,
    );
    zip.file(
      'ppt/slides/slide2.xml',
      `<?xml version="1.0"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree/></p:cSld></p:sld>`,
    );
    zip.file(
      'ppt/slides/_rels/slide2.xml.rels',
      `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout2.xml"/></Relationships>`,
    );

    const parsed = await parsePptxTemplate(await zip.generateAsync({ type: 'nodebuffer' }), 'ending-test.pptx');
    const ending = parsed.result.candidates.find((c) => c.id === parsed.result.assignments.ending);
    expect(ending?.roleSpec.staticVisual).toBe(true);
    // Safe frame clears the 20% crimson right panel (~256px + margin).
    expect((ending?.roleSpec.frame.x ?? 0) + (ending?.roleSpec.frame.w ?? 1280)).toBeLessThanOrEqual(1020);

    // Unfilled layout-level "感谢聆听" text box must NOT be baked into SVG chrome.
    const textEndingLayout = parsed.result.candidates.find((c) => c.name === '版式：文字尾页');
    const textEndingSvg = parsed.assets.get(textEndingLayout?.id ?? '')?.bytes.toString('utf8') ?? '';
    expect(textEndingSvg).not.toContain('感谢聆听');
  });

  it('示例页中部填充业务卡片被剥离，继承版式占位符的尾页不误标 staticVisual', async () => {
    const endingBg = makePng(80, 45, 2, () => [11, 37, 69, 255]);
    const zip = new JSZip();
    zip.file(
      'ppt/presentation.xml',
      `<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>`,
    );
    zip.file(
      'ppt/_rels/presentation.xml.rels',
      `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/></Relationships>`,
    );
    zip.file('ppt/media/ending-bg.png', endingBg);
    zip.file(
      'ppt/slideLayouts/slideLayout1.xml',
      `<?xml version="1.0"?><p:sldLayout type="obj" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld name="正文"><p:spTree/></p:cSld></p:sldLayout>`,
    );
    // Ending layout has a full-bleed background image AND a title placeholder whose xfrm is inherited by slide2.
    zip.file(
      'ppt/slideLayouts/slideLayout2.xml',
      `<?xml version="1.0"?><p:sldLayout type="title" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:cSld name="致谢尾页"><p:spTree>
        <p:pic><p:nvPicPr><p:cNvPr id="1" name="bg"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId1"/></p:blipFill><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="12192000" cy="6858000"/></a:xfrm></p:spPr></p:pic>
        <p:sp><p:nvSpPr><p:cNvPr id="2" name="EndingTitle"/><p:cNvSpPr/><p:nvPr><p:ph type="ctrTitle"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="1500000" y="2400000"/><a:ext cx="9000000" cy="1400000"/></a:xfrm></p:spPr><p:txBody><a:p><a:pPr algn="ctr"/><a:r><a:rPr sz="4800"><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:rPr><a:t/></a:r></a:p></p:txBody></p:sp>
      </p:spTree></p:cSld></p:sldLayout>`,
    );
    zip.file(
      'ppt/slideLayouts/_rels/slideLayout2.xml.rels',
      `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/ending-bg.png"/></Relationships>`,
    );
    // Slide 1 contains a mid-slide filled KPI card ("Revenue +20%") that must be stripped from template chrome.
    zip.file(
      'ppt/slides/slide1.xml',
      `<?xml version="1.0"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>
        <p:sp><p:nvSpPr><p:cNvPr id="10" name="KpiCard"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="2000000" y="2600000"/><a:ext cx="3000000" cy="900000"/></a:xfrm><a:prstGeom prst="roundRect"/><a:solidFill><a:srgbClr val="00529B"/></a:solidFill></p:spPr><p:txBody><a:p><a:r><a:t>Revenue +20%</a:t></a:r></a:p></p:txBody></p:sp>
      </p:spTree></p:cSld></p:sld>`,
    );
    zip.file(
      'ppt/slides/_rels/slide1.xml.rels',
      `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>`,
    );
    // Slide 2 uses the ending layout's title placeholder WITHOUT local `<a:xfrm>`.
    zip.file(
      'ppt/slides/slide2.xml',
      `<?xml version="1.0"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>
        <p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="ctrTitle"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:p><a:r><a:t>感谢聆听</a:t></a:r></a:p></p:txBody></p:sp>
      </p:spTree></p:cSld></p:sld>`,
    );
    zip.file(
      'ppt/slides/_rels/slide2.xml.rels',
      `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout2.xml"/></Relationships>`,
    );

    const parsed = await parsePptxTemplate(await zip.generateAsync({ type: 'nodebuffer' }), 'inherited-ending.pptx');
    const slide1Svg = parsed.assets.get('slide-1')?.bytes.toString('utf8') ?? '';
    expect(slide1Svg).not.toContain('Revenue +20%');

    const ending = parsed.result.candidates.find((c) => c.id === parsed.result.assignments.ending);
    expect(ending?.roleSpec.staticVisual).not.toBe(true);
    expect(ending?.roleSpec.titleBox).toBeDefined();
  });
});
