import type { DeckSlidePaletteDTO } from '@aw/shared';

type Rgb = { r: number; g: number; b: number };

/** Raw theme colour slots used to derive the fixed palette the slide renderer understands. */
export type ThemeColorScheme = {
  dk1: string;
  lt1: string;
  dk2: string | null;
  lt2: string | null;
  accent1: string;
  accent2: string | null;
  accent3: string | null;
  accent4: string | null;
  accent5: string | null;
  accent6: string | null;
};

const TEXT_MIN = 4.5;
const VISIBLE_MIN = 1.5;

export const isHexColor = (value: string): boolean => /^#[0-9a-f]{6}$/.test(value);

export function normalizeHex(value: string): string | undefined {
  const raw = value.startsWith('#') ? value.slice(1) : value;
  return /^[0-9a-fA-F]{6}$/.test(raw) ? `#${raw.toLowerCase()}` : undefined;
}

function rgb(hex: string): Rgb {
  const value = Number.parseInt(hex.slice(1), 16);
  return { r: (value >> 16) & 0xff, g: (value >> 8) & 0xff, b: value & 0xff };
}

function hexOf({ r, g, b }: Rgb): string {
  return `#${[r, g, b].map((part) => Math.round(part).toString(16).padStart(2, '0')).join('')}`;
}

function mix(a: string, b: string, weightB: number): string {
  const ca = rgb(a);
  const cb = rgb(b);
  return hexOf({
    r: ca.r + (cb.r - ca.r) * weightB,
    g: ca.g + (cb.g - ca.g) * weightB,
    b: ca.b + (cb.b - ca.b) * weightB,
  });
}

function relativeLuminance(hex: string): number {
  const { r, g, b } = rgb(hex);
  const linear = (channel: number) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

/** WCAG contrast ratio; exported for the parser's palette tests. */
export function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

const contrastOnAll = (foreground: string, backgrounds: readonly string[]): number =>
  Math.min(...backgrounds.map((background) => contrastRatio(foreground, background)));

const passes = (foreground: string, backgrounds: readonly string[], min: number) =>
  contrastOnAll(foreground, backgrounds) >= min - 1e-9;

/**
 * Keeps the theme colour when it is readable. Otherwise moves only as far toward black or white as the threshold
 * requires, which preserves the source hue better than replacing every failing accent with pure black or white.
 */
function ensureContrast(foreground: string, backgrounds: readonly string[], min: number): string {
  if (passes(foreground, backgrounds, min)) return foreground;
  const targets = ['#000000', '#ffffff'] as const;
  const target = targets.reduce((best, candidate) =>
    contrastOnAll(candidate, backgrounds) > contrastOnAll(best, backgrounds) ? candidate : best,
  );
  for (let step = 1; step <= 100; step += 1) {
    const candidate = mix(foreground, target, step / 100);
    if (passes(candidate, backgrounds, min)) return candidate;
  }
  return target;
}

function readableSurface(bg: string, accent: string): string {
  for (const weight of [0.06, 0.04, 0.02, 0]) {
    const candidate = mix(bg, accent, weight);
    // 正文只能选纯黑或纯白一侧作为最终落点时，surface 必须仍与 bg 共用同一侧，否则两者之间无可行文字色。
    if (
      contrastOnAll('#000000', [bg, candidate]) >= TEXT_MIN ||
      contrastOnAll('#ffffff', [bg, candidate]) >= TEXT_MIN
    ) {
      return candidate;
    }
  }
  return bg;
}

function readableOnFill(fill: string, scheme: ThemeColorScheme): string {
  for (const preferred of [scheme.lt1, scheme.dk1]) {
    if (contrastRatio(preferred, fill) >= TEXT_MIN) return preferred;
  }
  return contrastRatio('#000000', fill) >= contrastRatio('#ffffff', fill) ? '#000000' : '#ffffff';
}

/** Maps an arbitrary Office theme to the ten opaque colours used by previews, print and PowerPoint export. */
export function buildSlidePalette(scheme: ThemeColorScheme): DeckSlidePaletteDTO {
  const bg = normalizeHex(scheme.lt1);
  const sourceInk = normalizeHex(scheme.dk1);
  const sourceAccent = normalizeHex(scheme.accent1);
  if (bg === undefined || sourceInk === undefined || sourceAccent === undefined) {
    throw new Error('Theme colour scheme must already contain valid RGB values');
  }
  const surface = readableSurface(bg, sourceAccent);
  const surfaces = [bg, surface];
  const ink = ensureContrast(sourceInk, surfaces, TEXT_MIN);
  const sub = ensureContrast(mix(ink, bg, 0.28), surfaces, TEXT_MIN);
  const accent = ensureContrast(sourceAccent, surfaces, TEXT_MIN);
  const fill = ensureContrast(sourceAccent, surfaces, VISIBLE_MIN);
  const onFill = readableOnFill(fill, scheme);
  const line = ensureContrast(mix(bg, ink, 0.28), surfaces, VISIBLE_MIN);
  const sourceCodeBg = normalizeHex(scheme.dk2 ?? '') ?? sourceInk;
  const codeBg = ensureContrast(sourceCodeBg, surfaces, VISIBLE_MIN);
  const codeInk = readableOnFill(codeBg, scheme);
  return { bg, surface, ink, sub, accent, fill, onFill, line, codeBg, codeInk };
}
