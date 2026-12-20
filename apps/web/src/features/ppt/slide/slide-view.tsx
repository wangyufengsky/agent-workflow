import { SLIDE_FIT_MIN_SCALE, type SlideContent, SlideLayout, type ThemeId } from '@aw/shared';
import { type CSSProperties, useLayoutEffect, useRef } from 'react';
import { THEMES } from '../../../theme/registry.ts';
import type { ResolvedDeckTemplate } from '../template-queries.ts';
import { SLIDE_HEIGHT, SLIDE_WIDTH } from './geometry.ts';
import styles from './slide.module.css';
import { SlideBody } from './slide-body.tsx';
import { contentFrameOf, heroBoxesOf, templateRoleOf } from './template-layout.ts';

const FIT_STEP = 0.05;

/** The PPT's theme as variables on the page itself, not `:root`: a PPT keeps its theme in any app theme (23 §5.2). */
function builtInPaletteStyle(theme: ThemeId): CSSProperties {
  const p = THEMES[theme].slides;
  return {
    '--slide-bg': p.bg,
    '--slide-surface': p.surface,
    '--slide-ink': p.ink,
    '--slide-sub': p.sub,
    '--slide-accent': p.accent,
    '--slide-fill': p.fill,
    '--slide-on-fill': p.onFill,
    '--slide-line': p.line,
    '--slide-code-bg': p.codeBg,
    '--slide-code-ink': p.codeInk,
  } as CSSProperties;
}

function customTemplateStyle(
  resolved: ResolvedDeckTemplate,
  content: SlideContent | null,
): { style: CSSProperties; assetUrl: string | undefined; role: string; staticVisual: boolean } {
  const { role, spec } = templateRoleOf(resolved.template, content?.layout ?? null);
  const p = resolved.template.palette;
  const frame = contentFrameOf(spec);
  const hero = heroBoxesOf(spec);
  const staticVisual = content?.layout === SlideLayout.Ending && spec.staticVisual === true && spec.hasImage;

  const style = {
    '--slide-bg': spec.bg,
    '--slide-surface': p.surface,
    '--slide-ink': spec.ink,
    '--slide-sub': spec.sub,
    '--slide-accent': spec.accent,
    '--slide-fill': p.fill,
    '--slide-on-fill': p.onFill,
    '--slide-line': p.line,
    '--slide-code-bg': p.codeBg,
    '--slide-code-ink': p.codeInk,
    '--tpl-pad-top': `${frame.y}px`,
    '--tpl-pad-right': `${frame.padRight}px`,
    '--tpl-pad-bottom': `${frame.padBottom}px`,
    '--tpl-pad-left': `${frame.x}px`,
    '--tpl-gap': `${frame.gap}px`,
    '--tpl-title-h': `${frame.titleH}px`,
    '--tpl-content-title-size': `${Math.min(46, spec.titleSize ?? 44)}px`,
    '--tpl-hero-top': `${hero.title.y}px`,
    '--tpl-hero-left': `${hero.title.x}px`,
    '--tpl-hero-right': `${hero.padRight}px`,
    '--tpl-hero-w': `${hero.title.w}px`,
    '--tpl-hero-h': `${hero.title.h}px`,
    '--tpl-sub-top': `${hero.subtitle.y}px`,
    '--tpl-sub-left': `${hero.subtitle.x}px`,
    '--tpl-sub-w': `${hero.subtitle.w}px`,
    '--tpl-sub-h': `${hero.subtitle.h}px`,
    '--tpl-title-size': `${spec.titleSize ?? 58}px`,
    '--tpl-sub-size': `${spec.subtitleSize ?? 28}px`,
    '--tpl-align': hero.align,
    '--tpl-align-items': hero.align === 'center' ? 'center' : 'flex-start',
    '--tpl-table-size': `${frame.compactTable ? 18 : 21}px`,
  } as CSSProperties;

  return { style, assetUrl: resolved.assets[role], role, staticVisual };
}

const overflows = (el: Element) => el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1;

/**
 * Shrinks the page's text regions together until they fit, down to `SLIDE_FIT_MIN_SCALE`; whether text still does not
 * fit is reported (23 §5.4). Measured on the unscaled layout, so it does not depend on the shown size.
 */
function fitText(canvas: HTMLElement): boolean {
  const regions = [...canvas.querySelectorAll('[data-fit]')];
  for (let scale = 1; scale >= SLIDE_FIT_MIN_SCALE - 1e-9; scale -= FIT_STEP) {
    canvas.style.setProperty('--fit', String(scale));
    if (!regions.some(overflows)) return false;
  }
  return true;
}

/**
 * One page at `width` CSS pixels (23 §5.3): the 1280×720 canvas scaled down. Pages not made yet show their outline
 * title as a placeholder.
 */
export function SlideView({
  content,
  placeholder,
  theme,
  template,
  width,
  onOverflow,
}: {
  content: SlideContent | null;
  placeholder?: string;
  theme: ThemeId;
  template?: ResolvedDeckTemplate | null;
  width: number;
  onOverflow?(overflow: boolean): void;
}) {
  const canvas = useRef<HTMLDivElement>(null);
  const templateId = template?.template.id ?? null;
  const templateUpdatedAt = template?.template.updatedAt ?? 0;
  // Theme or template changes the slide's safe frame and type scale, so re-fit on switch.
  // biome-ignore lint/correctness/useExhaustiveDependencies: theme and template alter the CSS layout measured here
  useLayoutEffect(() => {
    if (canvas.current === null || content === null) return;
    const overflow = fitText(canvas.current);
    onOverflow?.(overflow);
  }, [content, onOverflow, theme, templateId, templateUpdatedAt]);

  const scale = width / SLIDE_WIDTH;
  const custom = template !== undefined && template !== null ? customTemplateStyle(template, content) : null;

  return (
    <div className={styles.frameBox} style={{ width, height: SLIDE_HEIGHT * scale }}>
      <div
        ref={canvas}
        className={custom !== null ? `${styles.canvas} ${styles.customTemplate}` : styles.canvas}
        style={{ ...(custom !== null ? custom.style : builtInPaletteStyle(theme)), transform: `scale(${scale})` }}
        data-testid="slide-canvas"
        data-deck-template={templateId ?? undefined}
      >
        {custom !== null && custom.assetUrl !== undefined && (
          <div className={styles.templateChrome} aria-hidden="true">
            <img className={styles.templateAsset} src={custom.assetUrl} alt="" data-template-asset={custom.role} />
          </div>
        )}
        {content === null ? (
          <div className={styles.placeholder}>{placeholder}</div>
        ) : custom?.staticVisual ? null : (
          <SlideBody content={content} />
        )}
      </div>
    </div>
  );
}
