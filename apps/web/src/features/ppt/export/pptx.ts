import {
  type DeckDTO,
  DeckTemplateLayer,
  type DeckTemplateSnapshotDTO,
  DeckThemeId,
  type SlideContent,
  type SlideContentOf,
  SlideLayout,
} from '@aw/shared';
import type PptxGenJS from 'pptxgenjs';
import type { SlidePalette } from '../../../theme/theme-definition.ts';
import { deckPaletteOf } from '../deck-appearance.ts';
import { emphasisRuns, SLIDE_HEIGHT, SLIDE_PX_PER_INCH, SLIDE_WIDTH } from '../slide/geometry.ts';
import { SPDB_ASSETS } from '../slide/spdb-assets.ts';

/*
 * The PowerPoint export (23 §6.2, D94): each layout as native text boxes, shapes and tables at the canvas's own
 * geometry (pixels of slide.module.css converted to inches and points), so the file stays editable. Fonts are named,
 * not embedded: PowerPoint substitutes them where they are missing.
 */

/** Chinese UI fonts PowerPoint, Keynote and WPS commonly have. */
const FONT_FACE = 'Microsoft YaHei';
const MONO_FONT_FACE = 'Consolas';

type Pptx = InstanceType<typeof PptxGenJS>;
type Slide = ReturnType<Pptx['addSlide']>;
type Runs = PptxGenJS.TextProps[];

const inch = (px: number) => px / SLIDE_PX_PER_INCH;
/** CSS pixels to points (1 pt = 4/3 px). */
const pt = (px: number) => px * 0.75;
const hex = (color: string) => color.slice(1);

/** The canvas's content frame (`.frame` in slide.module.css). */
const FRAME = { x: 88, y: 64, w: SLIDE_WIDTH - 2 * 88, titleH: 120, gap: 36, bottom: 56 };
const SPDB_FRAME = { x: 88, y: 64, w: 1104, titleH: 112, gap: 24, bottom: 90 };
type Frame = typeof FRAME;

type RenderStyle = {
  palette: SlidePalette;
  spdb: boolean;
  customTemplate: boolean;
  templateMaster: boolean;
  frame: Frame;
  font: string;
};

function renderStyleOf(theme: DeckThemeId, template: DeckTemplateSnapshotDTO | null): RenderStyle {
  const spdb = template === null && theme === DeckThemeId.SpdbBank;
  return {
    palette: deckPaletteOf({ theme, template }),
    spdb,
    customTemplate: template !== null,
    templateMaster: template !== null && template.decorations.length > 0,
    frame: spdb ? SPDB_FRAME : FRAME,
    font: template?.fontFamily ?? FONT_FACE,
  };
}

/** Text with its `**…**` runs bold in the accent colour; `paragraph` options start a new paragraph. */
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
  fontFace: string,
) {
  slide.addText(content, {
    x: inch(box.x),
    y: inch(box.y),
    w: inch(box.w),
    h: inch(box.h),
    fontFace,
    valign: 'top',
    margin: 0,
    fit: 'shrink',
    ...options,
  });
}

function title(slide: Slide, value: string, style: RenderStyle): void {
  const { palette: p, frame } = style;
  text(
    slide,
    runs(value, p),
    { x: frame.x, y: frame.y, w: frame.w, h: frame.titleH },
    {
      fontSize: pt(style.spdb ? 44 : 46),
      bold: true,
      color: hex(p.ink),
    },
    style.font,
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

/**
 * Height of text in a box `width` pixels wide, for boxes that hug their text like the canvas (slide.module.css):
 * Chinese text is about one em per character, so a line holds `width / size` of them.
 */
function textHeight(text: string, width: number, size: number, lineHeight = 1.4): number {
  const perLine = Math.max(1, Math.floor(width / size));
  return Math.ceil(text.replaceAll('**', '').length / perLine) * size * lineHeight;
}

/** `n` equal columns across the body with `gap` pixels between them. */
const columns = (n: number, gap: number, frame: Frame) =>
  Array.from({ length: n }, (_, i) => {
    const w = (frame.w - gap * (n - 1)) / n;
    return { x: frame.x + i * (w + gap), w };
  });

function cover(slide: Slide, c: SlideContentOf<'cover'> | SlideContentOf<'section'>, style: RenderStyle): void {
  const p = style.palette;
  const section = c.layout === SlideLayout.Section;
  if (style.spdb) {
    if (section) {
      text(
        slide,
        runs(c.title, p, {}, p.bg),
        { x: 100, y: 96, w: 900, h: 180 },
        { fontSize: pt(58), bold: true, color: hex(p.bg), valign: 'middle' },
        style.font,
      );
      if (c.subtitle !== undefined) {
        text(
          slide,
          runs(c.subtitle, p, {}, p.bg),
          { x: 100, y: 310, w: 900, h: 104 },
          { fontSize: pt(28), color: hex(p.bg) },
          style.font,
        );
      }
      return;
    }
    text(
      slide,
      runs(c.title, p),
      { x: 100, y: 210, w: 1000, h: 185 },
      { fontSize: pt(60), bold: true, color: hex(p.ink), valign: 'middle' },
      style.font,
    );
    if (c.subtitle !== undefined) {
      text(
        slide,
        runs(c.subtitle, p),
        { x: 100, y: 419, w: 1000, h: 104 },
        { fontSize: pt(28), color: hex(p.sub) },
        style.font,
      );
    }
    return;
  }

  if (section) {
    if (!style.customTemplate) slide.background = { color: hex(p.surface) };
    slide.addShape('rect', { x: 0, y: 0, w: inch(24), h: inch(720), fill: { color: hex(p.fill) } });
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
  const titleH = textHeight(c.title, 1056, 68, 1.2);
  text(
    slide,
    runs(c.title, p),
    { x: 112, y: 270, w: 1056, h: titleH },
    { fontSize: pt(68), bold: true, color: hex(p.ink) },
    style.font,
  );
  if (c.subtitle !== undefined) {
    const at = { x: 112, y: 270 + titleH + 28, w: 1056, h: 100 };
    text(slide, runs(c.subtitle, p), at, { fontSize: pt(30), color: hex(p.sub) }, style.font);
  }
}
function body(slide: Slide, c: SlideContent, style: RenderStyle): void {
  const p = style.palette;
  const frame = style.frame;
  const bodyY = frame.y + frame.titleH + frame.gap;
  const bodyH = SLIDE_HEIGHT - bodyY - frame.bottom;
  switch (c.layout) {
    case SlideLayout.Cover:
    case SlideLayout.Section:
      cover(slide, c, style);
      return;
    case SlideLayout.Bullets:
      title(slide, c.title, style);
      text(
        slide,
        bulletList(c.bullets, p, 30, 22),
        { x: frame.x, y: bodyY, w: frame.w, h: bodyH },
        {
          color: hex(p.ink),
        },
        style.font,
      );
      return;
    case SlideLayout.TwoColumn: {
      title(slide, c.title, style);
      const [left, right] = columns(2, 32, frame);
      for (const [column, at] of [
        [c.left, left],
        [c.right, right],
      ] as const) {
        if (at === undefined) continue;
        const inner = { x: at.x + 36, w: at.w - 72 };
        const bullets = column.bullets.reduce((h, b) => h + textHeight(b, inner.w - 26, 26) + 16, 0);
        box(slide, { x: at.x, y: bodyY, w: at.w, h: Math.min(bodyH, 100 + bullets + 32) }, p);
        text(
          slide,
          runs(column.heading, p),
          { ...inner, y: bodyY + 32, h: 48 },
          {
            fontSize: pt(30),
            bold: true,
            color: hex(p.accent),
          },
          style.font,
        );
        text(
          slide,
          bulletList(column.bullets, p, 26, 16),
          { ...inner, y: bodyY + 100, h: bodyH - 132 },
          {
            color: hex(p.ink),
          },
          style.font,
        );
      }
      return;
    }
    case SlideLayout.Cards: {
      title(slide, c.title, style);
      columns(c.cards.length, 32, frame).forEach((at, i) => {
        const card = c.cards[i];
        if (card === undefined) return;
        const inner = { x: at.x + 36, w: at.w - 72 };
        box(
          slide,
          { x: at.x, y: bodyY, w: at.w, h: Math.min(bodyH, 100 + textHeight(card.body, inner.w, 24) + 32) },
          p,
        );
        text(
          slide,
          runs(card.heading, p),
          { ...inner, y: bodyY + 32, h: 48 },
          {
            fontSize: pt(30),
            bold: true,
            color: hex(p.accent),
          },
          style.font,
        );
        text(
          slide,
          runs(card.body, p),
          { ...inner, y: bodyY + 100, h: bodyH - 132 },
          {
            fontSize: pt(24),
            color: hex(p.sub),
          },
          style.font,
        );
      });
      return;
    }
    case SlideLayout.Steps: {
      title(slide, c.title, style);
      const top = bodyY + 60;
      columns(c.steps.length, 28, frame).forEach((at, i, all) => {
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
          {
            fontSize: pt(32),
            bold: true,
            color: hex(p.onFill),
            align: 'center',
            valign: 'middle',
          },
          style.font,
        );
        const labelH = textHeight(step.label, at.w, 28);
        text(
          slide,
          runs(step.label, p),
          { x: at.x, y: top + 90, w: at.w, h: labelH },
          {
            fontSize: pt(28),
            bold: true,
            color: hex(p.ink),
          },
          style.font,
        );
        if (step.detail !== undefined) {
          text(
            slide,
            runs(step.detail, p),
            { x: at.x, y: top + 90 + labelH + 14, w: at.w, h: 140 },
            {
              fontSize: pt(22),
              color: hex(p.sub),
            },
            style.font,
          );
        }
      });
      return;
    }
    case SlideLayout.Stats: {
      title(slide, c.title, style);
      const top = bodyY + 80;
      columns(c.stats.length, 40, frame).forEach((at, i) => {
        const stat = c.stats[i];
        if (stat === undefined) return;
        slide.addShape('rect', { x: inch(at.x), y: inch(top), w: inch(6), h: inch(170), fill: { color: hex(p.fill) } });
        text(
          slide,
          stat.value,
          { x: at.x + 34, y: top, w: at.w - 34, h: 96 },
          {
            fontSize: pt(76),
            bold: true,
            color: hex(p.accent),
          },
          style.font,
        );
        text(
          slide,
          runs(stat.label, p),
          { x: at.x + 34, y: top + 104, w: at.w - 34, h: 70 },
          {
            fontSize: pt(26),
            color: hex(p.sub),
          },
          style.font,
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
          y: inch(bodyY),
          w: inch(frame.w),
          fontFace: style.font,
          fontSize: pt(style.spdb ? 18 : 22),
          margin: pt(style.spdb ? 8 : 12),
        },
      );
      return;
    }
    case SlideLayout.Code: {
      title(slide, c.title, style);
      const h = Math.min(c.caption === undefined ? bodyH : bodyH - 56, c.code.split('\n').length * 33 + 56);
      box(slide, { x: frame.x, y: bodyY, w: frame.w, h }, p, p.codeBg);
      text(
        slide,
        c.code,
        { x: frame.x + 32, y: bodyY + 28, w: frame.w - 64, h: h - 56 },
        {
          fontFace: MONO_FONT_FACE,
          fontSize: pt(22),
          color: hex(p.codeInk),
        },
        style.font,
      );
      text(
        slide,
        c.language,
        { x: frame.x + frame.w - 220, y: bodyY + 10, w: 200, h: 28 },
        {
          fontFace: MONO_FONT_FACE,
          fontSize: pt(18),
          color: hex(p.codeInk),
          align: 'right',
        },
        style.font,
      );
      if (c.caption !== undefined) {
        text(
          slide,
          runs(c.caption, p),
          { x: frame.x, y: bodyY + h + 20, w: frame.w, h: 36 },
          {
            fontSize: pt(22),
            color: hex(p.sub),
          },
          style.font,
        );
      }
      return;
    }
    case SlideLayout.Quote: {
      const mark = style.spdb
        ? { x: 136, y: 82, w: 180, h: 126, font: 144 }
        : { x: 136, y: 110, w: 200, h: 140, font: 160 };
      const quoteTop = style.spdb ? 212 : 250;
      const quoteSize = style.spdb ? 46 : 50;
      const quoteMax = style.spdb ? 340 : 380;
      text(slide, '“', mark, { fontSize: pt(mark.font), bold: true, color: hex(p.accent) }, style.font);
      const quoteH = Math.min(quoteMax, textHeight(c.quote, 1008, quoteSize, 1.35));
      text(
        slide,
        runs(c.quote, p),
        { x: 136, y: quoteTop, w: 1008, h: quoteH },
        {
          fontSize: pt(quoteSize),
          bold: true,
          color: hex(p.ink),
        },
        style.font,
      );
      if (c.attribution !== undefined) {
        text(
          slide,
          runs(c.attribution, p),
          { x: 136, y: quoteTop + quoteH + (style.spdb ? 20 : 24), w: 1008, h: style.spdb ? 44 : 50 },
          { fontSize: pt(style.spdb ? 24 : 26), color: hex(p.sub) },
          style.font,
        );
      }
      return;
    }
  }
}

const SPDB_CONTENT_MASTER = 'SPDB_BANK_CONTENT';
const SPDB_COVER_MASTER = 'SPDB_BANK_COVER';
const SPDB_SECTION_MASTER = 'SPDB_BANK_SECTION';
const CUSTOM_TEMPLATE_MASTER = 'CUSTOM_TEMPLATE_BODY';

function defineSpdbMasters(pptx: Pptx, style: RenderStyle): void {
  const p = style.palette;
  const full = { x: 0, y: 0, w: inch(SLIDE_WIDTH), h: inch(SLIDE_HEIGHT) };
  pptx.defineSlideMaster({
    title: SPDB_CONTENT_MASTER,
    background: { color: hex(p.bg) },
    objects: [{ image: { ...full, data: SPDB_ASSETS.footer } }],
  });
  pptx.defineSlideMaster({
    title: SPDB_COVER_MASTER,
    background: { color: hex(p.bg) },
    objects: [{ image: { ...full, data: SPDB_ASSETS.cover } }],
  });
  pptx.defineSlideMaster({
    title: SPDB_SECTION_MASTER,
    background: { color: hex(p.fill) },
    objects: [{ image: { ...full, data: SPDB_ASSETS.section } }, { image: { ...full, data: SPDB_ASSETS.sectionLogo } }],
  });
}

type Decoration = DeckTemplateSnapshotDTO['decorations'][number];

const decorationImage = (decoration: Decoration) => ({
  x: inch(decoration.x),
  y: inch(decoration.y),
  w: inch(decoration.w),
  h: inch(decoration.h),
  data: decoration.dataUrl,
});

/** Background artwork belongs to the master; foreground artwork is added to each slide above its native objects. */
function defineTemplateMaster(
  pptx: Pptx,
  style: RenderStyle,
  decorations: DeckTemplateSnapshotDTO['decorations'],
): void {
  const backgrounds = decorations.filter((decoration) => decoration.layer === DeckTemplateLayer.Background);
  pptx.defineSlideMaster({
    title: CUSTOM_TEMPLATE_MASTER,
    background: { color: hex(style.palette.bg) },
    ...(backgrounds.length === 0
      ? {}
      : { objects: backgrounds.map((decoration) => ({ image: decorationImage(decoration) })) }),
  });
}

type PptxMediaRel = { data?: string; Target?: string };
type PptxMediaOwner = { _relsMedia?: PptxMediaRel[] };

/**
 * PptxGenJS 4.0.1 gives every `addImage` call its own media target even when the data URL repeats across slides.
 * The version is pinned: share each decoration's first target so foreground layers do not duplicate the media part.
 */
function shareDecorationMedia(pptx: Pptx, decorations: DeckTemplateSnapshotDTO['decorations']): void {
  const assetData = new Set(decorations.map((decoration) => decoration.dataUrl));
  const targets = new Map<string, string>();
  const internals = pptx as unknown as { slideLayouts?: PptxMediaOwner[]; slides?: PptxMediaOwner[] };
  for (const owner of [...(internals.slideLayouts ?? []), ...(internals.slides ?? [])]) {
    for (const rel of owner._relsMedia ?? []) {
      if (rel.data === undefined || rel.Target === undefined || !assetData.has(rel.data)) continue;
      const shared = targets.get(rel.data);
      if (shared === undefined) targets.set(rel.data, rel.Target);
      else rel.Target = shared;
    }
  }
}

function spdbMasterOf(layout: SlideLayout): string {
  if (layout === SlideLayout.Cover) return SPDB_COVER_MASTER;
  if (layout === SlideLayout.Section) return SPDB_SECTION_MASTER;
  return SPDB_CONTENT_MASTER;
}

/** The PPT as .pptx bytes, in its own theme; pptxgenjs is loaded only now (not part of the first screen). */
export async function deckToPptx(deck: DeckDTO): Promise<Uint8Array> {
  const { default: PptxGenJSClass } = await import('pptxgenjs');
  const pptx = new PptxGenJSClass();
  pptx.layout = 'LAYOUT_WIDE';
  pptx.title = deck.title;
  const style = renderStyleOf(deck.theme, deck.template);
  if (style.spdb) defineSpdbMasters(pptx, style);
  if (style.templateMaster && deck.template !== null) defineTemplateMaster(pptx, style, deck.template.decorations);
  for (const page of deck.slides) {
    if (page.content === null) continue;
    const slide = style.spdb
      ? pptx.addSlide(spdbMasterOf(page.content.layout))
      : style.templateMaster
        ? pptx.addSlide(CUSTOM_TEMPLATE_MASTER)
        : pptx.addSlide();
    if (!style.spdb && !style.templateMaster) slide.background = { color: hex(style.palette.bg) };
    body(slide, page.content, style);
    for (const decoration of deck.template?.decorations ?? []) {
      if (decoration.layer === DeckTemplateLayer.Foreground) slide.addImage(decorationImage(decoration));
    }
    if (page.notes !== '') slide.addNotes(page.notes);
  }
  if (deck.template !== null) shareDecorationMedia(pptx, deck.template.decorations);
  const bytes = await pptx.write({ outputType: 'uint8array' });
  if (!(bytes instanceof Uint8Array)) throw new Error('pptxgenjs did not return bytes');
  return bytes;
}
