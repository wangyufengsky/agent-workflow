import type { DeckTemplatePalette } from '@aw/shared';
import { SaxesParser } from 'saxes';

/** Minimal XML element tree built with `saxes` (zero extra XML dependencies). */
export type XmlNode = {
  /** Local tag name without XML namespace prefix (e.g. `sp` for `p:sp`). */
  tag: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
};

export function localName(name: string): string {
  const colon = name.indexOf(':');
  return colon === -1 ? name : name.slice(colon + 1);
}

/** Parses an OOXML XML string into a lightweight element tree. */
export function parseXml(xml: string): XmlNode | null {
  const parser = new SaxesParser({ xmlns: false });
  const stack: XmlNode[] = [];
  let root: XmlNode | null = null;

  parser.on('opentag', (tag) => {
    const attrs: Record<string, string> = {};
    for (const [k, v] of Object.entries(tag.attributes)) {
      if (typeof v === 'string') {
        attrs[k] = v;
        const short = localName(k);
        if (!(short in attrs)) attrs[short] = v;
      }
    }
    const node: XmlNode = { tag: localName(tag.name), attrs, children: [], text: '' };
    const parent = stack[stack.length - 1];
    if (parent !== undefined) parent.children.push(node);
    else root = node;
    stack.push(node);
  });

  parser.on('text', (text) => {
    const top = stack[stack.length - 1];
    if (top !== undefined) top.text += text;
  });

  parser.on('closetag', () => {
    stack.pop();
  });

  parser.write(xml).close();
  return root;
}

export const child = (node: XmlNode | null | undefined, tag: string): XmlNode | undefined =>
  node?.children.find((c) => c.tag === tag);

export const children = (node: XmlNode | null | undefined, tag: string): XmlNode[] =>
  node === null || node === undefined ? [] : node.children.filter((c) => c.tag === tag);

export function findDescendant(node: XmlNode | null | undefined, tag: string): XmlNode | undefined {
  if (node === null || node === undefined) return undefined;
  for (const c of node.children) {
    if (c.tag === tag) return c;
    const nested = findDescendant(c, tag);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

export function findAllDescendants(node: XmlNode | null | undefined, tag: string, out: XmlNode[] = []): XmlNode[] {
  if (node === null || node === undefined) return out;
  for (const c of node.children) {
    if (c.tag === tag) out.push(c);
    findAllDescendants(c, tag, out);
  }
  return out;
}

export function allText(node: XmlNode | null | undefined): string {
  if (node === null || node === undefined) return '';
  if (node.tag === 't') return node.text;
  return node.children.map((c) => allText(c)).join('');
}

export function paragraphTexts(node: XmlNode | null | undefined): string[] {
  return findAllDescendants(node, 'p')
    .map((p) =>
      findAllDescendants(p, 't')
        .map((t) => t.text)
        .join('')
        .trim(),
    )
    .filter((line) => line.length > 0);
}

// ── Colour helpers & WCAG contrast ────────────────────────────────────────────

export type Rgb = [number, number, number];

export function hexToRgb(hex: string): Rgb {
  const clean = hex.startsWith('#') ? hex.slice(1) : hex;
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

export function rgbToHex([r, g, b]: Rgb): string {
  const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
  return `#${[clamp(r), clamp(g), clamp(b)].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

export function normalizeHex(value: string | undefined): string | null {
  if (value === undefined) return null;
  const clean = value.trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return null;
  return `#${clean.toLowerCase()}`;
}

export function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const [hi, lo] = la >= lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

export function isDarkColor(hex: string): boolean {
  return relativeLuminance(hex) < 0.35;
}

/** Max RGB channel spread (`0..255`): low values are neutral greys/blacks/whites, high values are saturated accents. */
export function colorSpread(hex: string): number {
  const [r, g, b] = hexToRgb(hex);
  return Math.max(r, g, b) - Math.min(r, g, b);
}

export function mixHex(a: string, b: string, weightB: number): string {
  const [r1, g1, b1] = hexToRgb(a);
  const [r2, g2, b2] = hexToRgb(b);
  const w = Math.max(0, Math.min(1, weightB));
  return rgbToHex([r1 + (r2 - r1) * w, g1 + (g2 - g1) * w, b1 + (b2 - b1) * w]);
}

/** Adjusts `fg` towards white or dark navy until contrast against `bg` reaches `minRatio`. */
export function ensureContrast(fg: string, bg: string, minRatio = 4.5): string {
  if (contrastRatio(fg, bg) >= minRatio) return fg;
  const target = isDarkColor(bg) ? '#ffffff' : '#111827';
  for (let step = 1; step <= 20; step++) {
    const candidate = mixHex(fg, target, step / 20);
    if (contrastRatio(candidate, bg) >= minRatio) return candidate;
  }
  return target;
}

export type ThemeColors = Record<string, string>;

const SCHEME_ALIAS: Record<string, string> = {
  bg1: 'lt1',
  tx1: 'dk1',
  bg2: 'lt2',
  tx2: 'dk2',
};

/** Resolves an OOXML colour node (`srgbClr`, `sysClr`, `schemeClr`) with common lum/tint/shade transforms. */
export function resolveColorNode(
  container: XmlNode | null | undefined,
  themeColors: ThemeColors,
): { hex: string; alpha: number } | null {
  if (container === null || container === undefined) return null;
  let base: string | null = null;
  let colorNode: XmlNode | undefined;

  const srgb = child(container, 'srgbClr');
  if (srgb !== undefined) {
    base = normalizeHex(srgb.attrs.val);
    colorNode = srgb;
  }
  if (base === null) {
    const sys = child(container, 'sysClr');
    if (sys !== undefined) {
      base = normalizeHex(sys.attrs.lastClr ?? sys.attrs.val);
      colorNode = sys;
    }
  }
  if (base === null) {
    const scheme = child(container, 'schemeClr');
    if (scheme !== undefined) {
      const key = scheme.attrs.val ?? '';
      const mapped = SCHEME_ALIAS[key] ?? key;
      base = normalizeHex(themeColors[key] ?? themeColors[mapped]);
      colorNode = scheme;
    }
  }
  if (base === null || colorNode === undefined) return null;

  let hex = base;
  let alpha = 1;
  const lumMod = Number(child(colorNode, 'lumMod')?.attrs.val);
  const lumOff = Number(child(colorNode, 'lumOff')?.attrs.val);
  const tint = Number(child(colorNode, 'tint')?.attrs.val);
  const shade = Number(child(colorNode, 'shade')?.attrs.val);
  const alphaNode = child(colorNode, 'alpha');

  if (Number.isFinite(tint) && tint > 0) hex = mixHex('#ffffff', hex, tint / 100000);
  if (Number.isFinite(shade) && shade > 0) hex = mixHex('#000000', hex, shade / 100000);
  if (Number.isFinite(lumMod) && lumMod > 0) {
    const mod = lumMod / 100000;
    const off = Number.isFinite(lumOff) ? lumOff / 100000 : 0;
    const [r, g, b] = hexToRgb(hex);
    hex = rgbToHex([r * mod + 255 * off, g * mod + 255 * off, b * mod + 255 * off]);
  }
  if (alphaNode !== undefined) {
    const parsed = Number(alphaNode.attrs.val);
    if (Number.isFinite(parsed)) alpha = Math.max(0, Math.min(1, parsed / 100000));
  }
  return { hex, alpha };
}

/** Parses `ppt/theme/theme1.xml` colour scheme into `{ dk1, lt1, dk2, lt2, accent1..6 }`. */
export function parseThemeColors(themeXml: string | null): ThemeColors {
  const defaults: ThemeColors = {
    dk1: '#17233c',
    lt1: '#ffffff',
    dk2: '#1f3a60',
    lt2: '#f2f6fb',
    accent1: '#00529b',
    accent2: '#c92a2a',
    accent3: '#2b8a3e',
    accent4: '#6741d9',
    accent5: '#0b7285',
    accent6: '#d9480f',
  };
  if (themeXml === null) return defaults;
  const root = parseXml(themeXml);
  const scheme = findDescendant(root, 'clrScheme');
  if (scheme === undefined) return defaults;
  const result: ThemeColors = { ...defaults };
  for (const entry of scheme.children) {
    const resolved = resolveColorNode(entry, result);
    if (resolved !== null) result[entry.tag] = resolved.hex;
  }
  return result;
}

/** Derives a contrast-safe 10-colour `DeckTemplatePalette` from parsed PPTX theme colours and content background. */
export function derivePalette(
  themeColors: ThemeColors,
  options: { contentBg?: string; preferredAccent?: string; preferredInk?: string } = {},
): DeckTemplatePalette {
  const bg = options.contentBg ?? themeColors.lt1 ?? '#ffffff';
  const darkBg = isDarkColor(bg);
  const rawInk = options.preferredInk ?? (darkBg ? (themeColors.lt1 ?? '#f5f6f7') : (themeColors.dk1 ?? '#17233c'));
  const rawAccent = options.preferredAccent ?? themeColors.accent1 ?? '#00529b';
  const surface = darkBg ? mixHex(bg, '#ffffff', 0.08) : mixHex(bg, rawAccent, 0.06);
  const ink = ensureContrast(ensureContrast(rawInk, bg, 4.5), surface, 4.5);
  const sub = ensureContrast(ensureContrast(mixHex(ink, bg, 0.34), bg, 4.5), surface, 4.5);
  const accent = ensureContrast(ensureContrast(rawAccent, bg, 4.5), surface, 4.5);
  const fill = rawAccent;
  const onFill = contrastRatio('#ffffff', fill) >= contrastRatio('#111827', fill) ? '#ffffff' : '#111827';
  const safeFill = contrastRatio(onFill, fill) >= 4.5 ? fill : ensureContrast(fill, onFill, 4.5);
  const line = darkBg ? mixHex(bg, '#ffffff', 0.22) : mixHex(bg, safeFill, 0.22);
  const codeBg = darkBg ? mixHex(bg, '#000000', 0.25) : mixHex('#0f172a', safeFill, 0.25);
  const codeInk = ensureContrast('#f2f7ff', codeBg, 7);

  return { bg, surface, ink, sub, accent, fill: safeFill, onFill, line, codeBg, codeInk };
}
