import {
  DECK_TEMPLATE_ROLES,
  type DeckDTO,
  DeckTemplateRole,
  type DeckTemplateRoleSpec,
  type SlideContent,
  type SlideContentOf,
  SlideLayout,
} from '@aw/shared';
import type PptxGenJS from 'pptxgenjs';
import { THEMES } from '../../../theme/registry.ts';
import type { SlidePalette } from '../../../theme/theme-definition.ts';
import { emphasisRuns, SLIDE_HEIGHT, SLIDE_PX_PER_INCH, SLIDE_WIDTH } from '../slide/geometry.ts';
import { contentFrameOf, templateRoleOf } from '../slide/template-layout.ts';
import type { ResolvedDeckTemplate } from '../template-queries.ts';

/*
 * The PowerPoint export (23 §6.2, D94): each layout as native text boxes, shapes and tables at the canvas's own
 * geometry (pixels of slide.module.css converted to inches and points), so the file stays editable. When a deck uses
 * an imported template, each role's chrome lives on a named slide master so exported slides stay editable.
 */

const FONT_FACE = 'Microsoft YaHei';
const MONO_FONT_FACE = 'Consolas';

type Pptx = InstanceType<typeof PptxGenJS>;
type Slide = ReturnType<Pptx['addSlide']>;
type Runs = PptxGenJS.TextProps[];

const inch = (px: number) => px / SLIDE_PX_PER_INCH;
const pt = (px: number) => px * 0.75;
const hex = (color: string) => color.slice(1);

type ContentFrame = {
  x: number;
  y: number;
  w: number;
  titleH: number;
  gap: number;
  bodyY: number;
  bodyH: number;
  compactTable: boolean;
};

const DEFAULT_FRAME: ContentFrame = {
  x: 88,
  y: 64,
  w: SLIDE_WIDTH - 2 * 88,
  titleH: 120,
  gap: 36,
  bodyY: 64 + 120 + 36,
  bodyH: SLIDE_HEIGHT - (64 + 120 + 36) - 56,
  compactTable: false,
};

type RenderStyle = {
  palette: SlidePalette;
  frame: ContentFrame;
  roleSpec: DeckTemplateRoleSpec | null;
};

function runs(text: string, p: SlidePalette, paragraph: PptxGenJS.TextPropsOptions = {}, strongColor = p.accent): Runs {
  const parts = emphasisRuns(text);
  return parts.map((run, i) => ({
    text: run.text,
    options: {
      ...(i === 0 ? paragraph : {}),
      ...(run.strong ? { bold: true, color: hex(strongColor) } : {}),
      ...(i === parts.length - 1 ? { breakLine: true } : {}),
    },
  }));
}

function bulletList(items: readonly string[], p: SlidePalette, sizePx: number, gapPx: number): Runs {
  return items.flatMap((item) =>
    runs(item, p, { bullet: { code: '25CF', indent: pt(sizePx) }, paraSpaceAfter: pt(gapPx), fontSize: pt(sizePx) }),
  );
}

function text(
  slide: Slide,
  content: Runs | string,
  box: { x: number; y: number; w: number; h: number },
  options: PptxGenJS.TextPropsOptions,
) {
  slide.addText(content, {
    x: inch(box.x),
    y: inch(box.y),
    w: inch(box.w),
    h: inch(box.h),
    fontFace: FONT_FACE,
    valign: 'top',
    margin: 0,
    fit: 'shrink',
    ...options,
  });
}

function title(slide: Slide, value: string, style: RenderStyle): void {
  const { palette: p, frame, roleSpec } = style;
  const sizePx = roleSpec !== null ? Math.min(46, roleSpec.titleSize ?? 44) : 46;
  text(
    slide,
    runs(value, p),
    { x: frame.x, y: frame.y, w: frame.w, h: frame.titleH },
    {
      fontSize: pt(sizePx),
      bold: true,
      color: hex(p.ink),
    },
  );
}

function box(slide: Slide, at: { x: number; y: number; w: number; h: number }, p: SlidePalette, fill = p.surface) {
  slide.addShape('roundRect', {
    x: inch(at.x),
    y: inch(at.y),
    w: inch(at.w),
    h: inch(at.h),
    rectRadius: inch(20),
    fill: { color: hex(fill) },
    line: { color: hex(p.line), width: 1.5 },
  });
}

function textHeight(value: string, width: number, size: number, lineHeight = 1.4): number {
  const perLine = Math.max(1, Math.floor(width / size));
  return Math.ceil(value.replaceAll('**', '').length / perLine) * size * lineHeight;
}

const columnsOf = (frame: ContentFrame, n: number, gap: number) =>
  Array.from({ length: n }, (_, i) => {
    const w = (frame.w - gap * (n - 1)) / n;
    return { x: frame.x + i * (w + gap), w };
  });

function hero(
  slide: Slide,
  c: SlideContentOf<'cover'> | SlideContentOf<'section'> | SlideContentOf<'ending'>,
  style: RenderStyle,
): void {
  const { palette: p, roleSpec } = style;
  if (roleSpec !== null) {
    const heroBox = roleSpec.titleBox ?? roleSpec.frame;
    const titleSize = roleSpec.titleSize ?? 58;
    const subSize = roleSpec.subtitleSize ?? 28;
    const align = roleSpec.align ?? 'left';
    const titleH = Math.max(120, Math.min(220, heroBox.h));
    text(
      slide,
      runs(c.title, p, {}, roleSpec.accent),
      { x: heroBox.x, y: heroBox.y, w: heroBox.w, h: titleH },
      { fontSize: pt(titleSize), bold: true, color: hex(roleSpec.ink), valign: 'middle', align },
    );
    if (c.subtitle !== undefined) {
      const subBox = roleSpec.subtitleBox ?? {
        x: heroBox.x,
        y: heroBox.y + titleH + 24,
        w: heroBox.w,
        h: 96,
      };
      text(slide, runs(c.subtitle, p, {}, roleSpec.accent), subBox, {
        fontSize: pt(subSize),
        color: hex(roleSpec.sub),
        align,
      });
    }
    return;
  }

  const section = c.layout === SlideLayout.Section;
  const ending = c.layout === SlideLayout.Ending;
  if (section) {
    slide.background = { color: hex(p.surface) };
    slide.addShape('rect', { x: 0, y: 0, w: inch(24), h: inch(720), fill: { color: hex(p.fill) } });
  } else if (ending) {
    slide.background = { color: hex(p.surface) };
    slide.addShape('roundRect', {
      x: inch((SLIDE_WIDTH - 96) / 2),
      y: inch(224),
      w: inch(96),
      h: inch(10),
      rectRadius: inch(5),
      fill: { color: hex(p.fill) },
    });
  } else {
    slide.addShape('roundRect', {
      x: inch(112),
      y: inch(236),
      w: inch(96),
      h: inch(10),
      rectRadius: inch(5),
      fill: { color: hex(p.fill) },
    });
  }
  const titleSize = ending ? 64 : 68;
  const titleH = textHeight(c.title, 1056, titleSize, 1.2);
  text(
    slide,
    runs(c.title, p),
    { x: 112, y: 270, w: 1056, h: titleH },
    { fontSize: pt(titleSize), bold: true, color: hex(p.ink), ...(ending ? { align: 'center' } : {}) },
  );
  if (c.subtitle !== undefined) {
    const at = { x: 112, y: 270 + titleH + 28, w: 1056, h: 100 };
    text(slide, runs(c.subtitle, p), at, {
      fontSize: pt(ending ? 28 : 30),
      color: hex(p.sub),
      ...(ending ? { align: 'center' } : {}),
    });
  }
}

function body(slide: Slide, c: SlideContent, style: RenderStyle): void {
  const { palette: p, frame } = style;
  switch (c.layout) {
    case SlideLayout.Cover:
    case SlideLayout.Section:
    case SlideLayout.Ending:
      hero(slide, c, style);
      return;
    case SlideLayout.Bullets:
      title(slide, c.title, style);
      text(
        slide,
        bulletList(c.bullets, p, 30, 22),
        { x: frame.x, y: frame.bodyY, w: frame.w, h: frame.bodyH },
        { color: hex(p.ink) },
      );
      return;
    case SlideLayout.TwoColumn: {
      title(slide, c.title, style);
      const [left, right] = columnsOf(frame, 2, 32);
      for (const [column, at] of [
        [c.left, left],
        [c.right, right],
      ] as const) {
        if (at === undefined) continue;
        const inner = { x: at.x + 36, w: at.w - 72 };
        const bullets = column.bullets.reduce((h, b) => h + textHeight(b, inner.w - 26, 26) + 16, 0);
        box(slide, { x: at.x, y: frame.bodyY, w: at.w, h: Math.min(frame.bodyH, 100 + bullets + 32) }, p);
        text(
          slide,
          runs(column.heading, p),
          { ...inner, y: frame.bodyY + 32, h: 48 },
          { fontSize: pt(30), bold: true, color: hex(p.accent) },
        );
        text(
          slide,
          bulletList(column.bullets, p, 26, 16),
          { ...inner, y: frame.bodyY + 100, h: frame.bodyH - 132 },
          { color: hex(p.ink) },
        );
      }
      return;
    }
    case SlideLayout.Cards: {
      title(slide, c.title, style);
      columnsOf(frame, c.cards.length, 32).forEach((at, i) => {
        const card = c.cards[i];
        if (card === undefined) return;
        const inner = { x: at.x + 36, w: at.w - 72 };
        box(
          slide,
          { x: at.x, y: frame.bodyY, w: at.w, h: Math.min(frame.bodyH, 100 + textHeight(card.body, inner.w, 24) + 32) },
          p,
        );
        text(
          slide,
          runs(card.heading, p),
          { ...inner, y: frame.bodyY + 32, h: 48 },
          { fontSize: pt(30), bold: true, color: hex(p.accent) },
        );
        text(
          slide,
          runs(card.body, p),
          { ...inner, y: frame.bodyY + 100, h: frame.bodyH - 132 },
          { fontSize: pt(24), color: hex(p.sub) },
        );
      });
      return;
    }
    case SlideLayout.Steps: {
      title(slide, c.title, style);
      const top = frame.bodyY + 56;
      columnsOf(frame, c.steps.length, 28).forEach((at, i, all) => {
        const step = c.steps[i];
        if (step === undefined) return;
        const next = all[i + 1];
        if (next !== undefined) {
          slide.addShape('rect', {
            x: inch(at.x + 84),
            y: inch(top + 34),
            w: inch(next.x - at.x - 104),
            h: inch(4),
            fill: { color: hex(p.line) },
          });
        }
        slide.addShape('ellipse', {
          x: inch(at.x),
          y: inch(top),
          w: inch(72),
          h: inch(72),
          fill: { color: hex(p.fill) },
        });
        text(
          slide,
          String(i + 1),
          { x: at.x, y: top, w: 72, h: 72 },
          { fontSize: pt(32), bold: true, color: hex(p.onFill), align: 'center', valign: 'middle' },
        );
        const labelH = textHeight(step.label, at.w, 28);
        text(
          slide,
          runs(step.label, p),
          { x: at.x, y: top + 90, w: at.w, h: labelH },
          { fontSize: pt(28), bold: true, color: hex(p.ink) },
        );
        if (step.detail !== undefined) {
          text(
            slide,
            runs(step.detail, p),
            { x: at.x, y: top + 90 + labelH + 14, w: at.w, h: 140 },
            { fontSize: pt(22), color: hex(p.sub) },
          );
        }
      });
      return;
    }
    case SlideLayout.Stats: {
      title(slide, c.title, style);
      const top = frame.bodyY + 72;
      columnsOf(frame, c.stats.length, 40).forEach((at, i) => {
        const stat = c.stats[i];
        if (stat === undefined) return;
        slide.addShape('rect', { x: inch(at.x), y: inch(top), w: inch(6), h: inch(170), fill: { color: hex(p.fill) } });
        text(
          slide,
          stat.value,
          { x: at.x + 34, y: top, w: at.w - 34, h: 96 },
          { fontSize: pt(76), bold: true, color: hex(p.accent) },
        );
        text(
          slide,
          runs(stat.label, p),
          { x: at.x + 34, y: top + 104, w: at.w - 34, h: 70 },
          { fontSize: pt(26), color: hex(p.sub) },
        );
      });
      return;
    }
    case SlideLayout.Table: {
      title(slide, c.title, style);
      const cell = (value: string, header: boolean): PptxGenJS.TableCell => ({
        text: runs(value, p),
        options: header
          ? { bold: true, color: hex(p.onFill), fill: { color: hex(p.fill) } }
          : { color: hex(p.ink), border: { type: 'solid', color: hex(p.line), pt: 1.5 } },
      });
      slide.addTable(
        [c.columns.map((column) => cell(column, true)), ...c.rows.map((row) => row.map((value) => cell(value, false)))],
        {
          x: inch(frame.x),
          y: inch(frame.bodyY),
          w: inch(frame.w),
          fontFace: FONT_FACE,
          fontSize: pt(frame.compactTable ? 18 : 22),
          margin: pt(frame.compactTable ? 8 : 12),
        },
      );
      return;
    }
    case SlideLayout.Code: {
      title(slide, c.title, style);
      const h = Math.min(c.caption === undefined ? frame.bodyH : frame.bodyH - 56, c.code.split('\n').length * 33 + 56);
      box(slide, { x: frame.x, y: frame.bodyY, w: frame.w, h }, p, p.codeBg);
      text(
        slide,
        c.code,
        { x: frame.x + 32, y: frame.bodyY + 28, w: frame.w - 64, h: h - 56 },
        { fontFace: MONO_FONT_FACE, fontSize: pt(22), color: hex(p.codeInk) },
      );
      text(
        slide,
        c.language,
        { x: frame.x + frame.w - 220, y: frame.bodyY + 10, w: 200, h: 28 },
        { fontFace: MONO_FONT_FACE, fontSize: pt(18), color: hex(p.codeInk), align: 'right' },
      );
      if (c.caption !== undefined) {
        text(
          slide,
          runs(c.caption, p),
          { x: frame.x, y: frame.bodyY + h + 20, w: frame.w, h: 36 },
          { fontSize: pt(22), color: hex(p.sub) },
        );
      }
      return;
    }
    case SlideLayout.Quote: {
      const compact = style.roleSpec !== null;
      const left = compact ? Math.max(88, frame.x) : 136;
      const width = compact ? Math.min(1008, frame.w) : 1008;
      const markY = compact ? frame.y + 16 : 110;
      const quoteTop = compact ? markY + 128 : 250;
      const quoteSize = compact ? 44 : 50;
      const quoteMax = compact ? 340 : 380;
      text(
        slide,
        '“',
        { x: left, y: markY, w: 180, h: 126 },
        { fontSize: pt(compact ? 140 : 160), bold: true, color: hex(p.accent) },
      );
      const quoteH = Math.min(quoteMax, textHeight(c.quote, width, quoteSize, 1.35));
      text(
        slide,
        runs(c.quote, p),
        { x: left, y: quoteTop, w: width, h: quoteH },
        { fontSize: pt(quoteSize), bold: true, color: hex(p.ink) },
      );
      if (c.attribution !== undefined) {
        text(
          slide,
          runs(c.attribution, p),
          { x: left, y: quoteTop + quoteH + 20, w: width, h: 46 },
          { fontSize: pt(compact ? 24 : 26), color: hex(p.sub) },
        );
      }
      return;
    }
  }
}

/** Rasterizes an SVG data URL into a 1280×720 PNG data URL in browser/Electron so PowerPoint renders it everywhere. */
async function toPowerPointImageData(dataUrl: string): Promise<string> {
  if (!dataUrl.startsWith('data:image/svg+xml') || typeof document === 'undefined' || typeof Image === 'undefined') {
    return dataUrl;
  }
  const img = new Image();
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error('Failed to rasterize PPT template SVG'));
    img.src = dataUrl;
  });
  const canvas = document.createElement('canvas');
  canvas.width = SLIDE_WIDTH;
  canvas.height = SLIDE_HEIGHT;
  const ctx = canvas.getContext('2d');
  if (ctx === null) return dataUrl;
  ctx.drawImage(img, 0, 0, SLIDE_WIDTH, SLIDE_HEIGHT);
  return canvas.toDataURL('image/png');
}

const MASTER_NAME: Record<DeckTemplateRole, string> = {
  [DeckTemplateRole.Cover]: 'AW_TEMPLATE_COVER',
  [DeckTemplateRole.Section]: 'AW_TEMPLATE_SECTION',
  [DeckTemplateRole.Content]: 'AW_TEMPLATE_CONTENT',
  [DeckTemplateRole.Ending]: 'AW_TEMPLATE_ENDING',
};

/** The PPT as .pptx bytes, in its built-in theme or imported template; pptxgenjs is loaded on demand. */
export async function deckToPptx(deck: DeckDTO, resolvedTemplate?: ResolvedDeckTemplate | null): Promise<Uint8Array> {
  const { default: PptxGenJSClass } = await import('pptxgenjs');
  const pptx = new PptxGenJSClass();
  pptx.layout = 'LAYOUT_WIDE';
  pptx.title = deck.title;

  const full = { x: 0, y: 0, w: inch(SLIDE_WIDTH), h: inch(SLIDE_HEIGHT) };
  if (resolvedTemplate !== undefined && resolvedTemplate !== null) {
    for (const role of DECK_TEMPLATE_ROLES) {
      const spec = resolvedTemplate.template.roles[role];
      if (spec === null) continue;
      const rawImage = resolvedTemplate.assets[role];
      const imageData = rawImage !== undefined ? await toPowerPointImageData(rawImage) : undefined;
      pptx.defineSlideMaster({
        title: MASTER_NAME[role],
        background: { color: hex(spec.bg) },
        ...(imageData !== undefined ? { objects: [{ image: { ...full, data: imageData } }] } : {}),
      });
    }
  }

  const basePalette = resolvedTemplate?.template.palette ?? THEMES[deck.theme].slides;
  for (const page of deck.slides) {
    if (page.content === null) continue;
    if (resolvedTemplate !== undefined && resolvedTemplate !== null) {
      const { role, spec } = templateRoleOf(resolvedTemplate.template, page.content.layout);
      const slide = pptx.addSlide({ masterName: MASTER_NAME[role] });
      const rolePalette: SlidePalette = {
        ...basePalette,
        bg: spec.bg,
        ink: spec.ink,
        sub: spec.sub,
        accent: spec.accent,
      };
      const frame = contentFrameOf(spec);
      body(slide, page.content, { palette: rolePalette, frame, roleSpec: spec });
      if (page.notes !== '') slide.addNotes(page.notes);
    } else {
      const slide = pptx.addSlide();
      slide.background = { color: hex(basePalette.bg) };
      body(slide, page.content, { palette: basePalette, frame: DEFAULT_FRAME, roleSpec: null });
      if (page.notes !== '') slide.addNotes(page.notes);
    }
  }
  const bytes = await pptx.write({ outputType: 'uint8array' });
  if (!(bytes instanceof Uint8Array)) throw new Error('pptxgenjs did not return bytes');
  return bytes;
}
