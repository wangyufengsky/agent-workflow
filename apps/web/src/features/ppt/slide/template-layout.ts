import { type DeckTemplateDTO, DeckTemplateRole, type DeckTemplateRoleSpec, SlideLayout } from '@aw/shared';
import { SLIDE_HEIGHT, SLIDE_WIDTH } from './geometry.ts';

/** Picks which template role (cover / section / content / ending) styles a given slide layout. */
export function templateRoleOf(
  template: DeckTemplateDTO,
  layout: SlideLayout | null,
): { role: DeckTemplateRole; spec: DeckTemplateRoleSpec } {
  if (layout === SlideLayout.Cover) {
    return { role: DeckTemplateRole.Cover, spec: template.roles.cover };
  }
  if (layout === SlideLayout.Section) {
    return { role: DeckTemplateRole.Section, spec: template.roles.section };
  }
  if (layout === SlideLayout.Ending) {
    if (template.roles.ending !== null) {
      return { role: DeckTemplateRole.Ending, spec: template.roles.ending };
    }
    return { role: DeckTemplateRole.Cover, spec: template.roles.cover };
  }
  return { role: DeckTemplateRole.Content, spec: template.roles.content };
}

/** Derived content frame geometry on the 1280×720 canvas, shared by SlideView CSS variables and PPTX export. */
export function contentFrameOf(spec: DeckTemplateRoleSpec): {
  x: number;
  y: number;
  w: number;
  h: number;
  padRight: number;
  padBottom: number;
  titleH: number;
  gap: number;
  bodyY: number;
  bodyH: number;
  compactTable: boolean;
} {
  const x = spec.frame.x;
  const y = spec.frame.y;
  const w = spec.frame.w;
  const h = spec.frame.h;
  const padRight = Math.max(40, SLIDE_WIDTH - x - w);
  const padBottom = Math.max(40, SLIDE_HEIGHT - y - h);
  const compact = padBottom >= 72 || h < 560;
  const titleH = compact ? 112 : 120;
  const gap = compact ? 24 : 36;
  const bodyY = y + titleH + gap;
  const bodyH = Math.max(240, SLIDE_HEIGHT - bodyY - padBottom);
  return { x, y, w, h, padRight, padBottom, titleH, gap, bodyY, bodyH, compactTable: compact };
}

/**
 * Derived title and subtitle boxes for hero roles (cover / section / ending), shared by SlideView and PPTX export.
 * Guarantees the subtitle never overlaps the title and stays inside the bottom safe area.
 */
export function heroBoxesOf(spec: DeckTemplateRoleSpec): {
  title: { x: number; y: number; w: number; h: number };
  subtitle: { x: number; y: number; w: number; h: number };
  padRight: number;
  align: 'left' | 'center';
} {
  const frame = contentFrameOf(spec);
  const rawHero = spec.titleBox ?? spec.frame;
  const titleH = Math.max(120, Math.min(220, rawHero.h));
  const title = { x: rawHero.x, y: rawHero.y, w: rawHero.w, h: titleH };
  const align = spec.align ?? 'left';

  const rawSub = spec.subtitleBox ?? {
    x: title.x,
    y: title.y + title.h + 24,
    w: title.w,
    h: 120,
  };
  const subY = Math.max(title.y + title.h + 20, rawSub.y);
  const maxSubH = Math.max(48, SLIDE_HEIGHT - frame.padBottom - subY);
  const subtitle = {
    x: align === 'center' ? title.x : rawSub.x,
    y: subY,
    w: align === 'center' ? title.w : rawSub.w,
    h: Math.min(maxSubH, Math.max(48, rawSub.h)),
  };
  const padRight = Math.max(40, SLIDE_WIDTH - title.x - title.w);
  return { title, subtitle, padRight, align };
}
