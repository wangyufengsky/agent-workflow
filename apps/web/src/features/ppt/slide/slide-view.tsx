import { DeckTemplateLayer, DeckThemeId, SLIDE_FIT_MIN_SCALE, type SlideContent, SlideLayout } from '@aw/shared';
import { type CSSProperties, useLayoutEffect, useRef } from 'react';
import type { SlidePalette } from '../../../theme/theme-definition.ts';
import { type DeckTemplateLikeness, deckPaletteOf } from '../deck-appearance.ts';
import { SLIDE_HEIGHT, SLIDE_WIDTH } from './geometry.ts';
import styles from './slide.module.css';
import { SlideBody } from './slide-body.tsx';
import { SPDB_ASSETS } from './spdb-assets.ts';

const FIT_STEP = 0.05;

/** The PPT's theme as variables on the page itself, not :root: a PPT keeps its theme in any app theme (23 §5.2). */
function paletteStyle(p: SlidePalette): CSSProperties {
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

/** Decorative master images of an imported template: backgrounds go behind the body, brand marks above it. */
function TemplateDecorations({ template }: { template: DeckTemplateLikeness | null }) {
  if (template === null || !('decorations' in template) || template.decorations.length === 0) return null;
  return (
    <div className={styles.templateDecorations} aria-hidden="true">
      {template.decorations.map((decoration) => (
        <img
          key={`${template.id}:${decoration.layer}:${decoration.x}:${decoration.y}:${decoration.w}:${decoration.h}:${decoration.dataUrl}`}
          className={
            decoration.layer === DeckTemplateLayer.Background
              ? `${styles.templateAsset} ${styles.templateBackground}`
              : `${styles.templateAsset} ${styles.templateForeground}`
          }
          src={decoration.dataUrl}
          alt=""
          draggable={false}
          data-deck-asset={decoration.layer}
          style={{
            left: decoration.x,
            top: decoration.y,
            width: decoration.w,
            height: decoration.h,
          }}
        />
      ))}
    </div>
  );
}

const overflows = (el: Element) => el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1;

/**
 * Shrinks the page's text regions together until they fit, down to SLIDE_FIT_MIN_SCALE; whether text still does not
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

/** Decorative bank artwork: cover and section pages have their own artwork, every other page carries the footer. */
function SpdbBankDecoration({ content }: { content: SlideContent | null }) {
  if (content?.layout === SlideLayout.Cover) {
    return (
      <div className={styles.spdbChrome} aria-hidden="true">
        <img
          className={[styles.spdbAsset, styles.spdbCover].join(' ')}
          src={SPDB_ASSETS.cover}
          alt=""
          data-spdb-asset="cover"
        />
      </div>
    );
  }
  if (content?.layout === SlideLayout.Section) {
    return (
      <div className={styles.spdbChrome} aria-hidden="true">
        <img
          className={[styles.spdbAsset, styles.spdbSection].join(' ')}
          src={SPDB_ASSETS.section}
          alt=""
          data-spdb-asset="section"
        />
        <img
          className={[styles.spdbAsset, styles.spdbSectionLogo].join(' ')}
          src={SPDB_ASSETS.sectionLogo}
          alt=""
          data-spdb-asset="sectionLogo"
        />
      </div>
    );
  }
  return (
    <div className={styles.spdbChrome} aria-hidden="true">
      <img
        className={[styles.spdbAsset, styles.spdbFooter].join(' ')}
        src={SPDB_ASSETS.footer}
        alt=""
        data-spdb-asset="footer"
      />
    </div>
  );
}

/**
 * One page at the requested width in CSS pixels (23 §5.3): the 1280×720 canvas scaled down. Pages not made yet show
 * their outline title as a placeholder.
 */
export function SlideView({
  content,
  placeholder,
  theme,
  template = null,
  width,
  onOverflow,
}: {
  content: SlideContent | null;
  placeholder?: string;
  theme: DeckThemeId;
  template?: DeckTemplateLikeness | null;
  width: number;
  onOverflow?(overflow: boolean): void;
}) {
  const canvas = useRef<HTMLDivElement>(null);
  // Theme or imported font changes the slide's metrics, so fit the same content again after switching.
  // biome-ignore lint/correctness/useExhaustiveDependencies: theme/template changes the CSS layout measured by this effect
  useLayoutEffect(() => {
    if (canvas.current === null || content === null) return;
    const overflow = fitText(canvas.current);
    onOverflow?.(overflow);
  }, [content, onOverflow, theme, template]);
  const scale = width / SLIDE_WIDTH;
  const palette = deckPaletteOf({ theme, template });
  const isSpdbBank = template === null && theme === DeckThemeId.SpdbBank;
  const fontFamily = template?.fontFamily ? `${JSON.stringify(template.fontFamily)}, var(--font)` : undefined;
  return (
    <div className={styles.frameBox} style={{ width, height: SLIDE_HEIGHT * scale }}>
      <div
        ref={canvas}
        className={isSpdbBank ? [styles.canvas, styles.spdbBank].join(' ') : styles.canvas}
        style={{
          ...paletteStyle(palette),
          ...(fontFamily === undefined ? {} : { fontFamily }),
          transform: `scale(${scale})`,
        }}
        data-deck-theme={theme}
        data-deck-template={template?.id}
        data-testid="slide-canvas"
      >
        {isSpdbBank && <SpdbBankDecoration content={content} />}
        <TemplateDecorations template={template} />
        <div className={styles.slideContent}>
          {content === null ? <div className={styles.placeholder}>{placeholder}</div> : <SlideBody content={content} />}
        </div>
      </div>
    </div>
  );
}
