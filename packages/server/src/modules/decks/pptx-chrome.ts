import { inflateSync } from 'node:zlib';
import type { DeckTemplateAssetMime } from '@aw/shared';
import {
  child,
  children,
  findDescendant,
  hexToRgb,
  paragraphTexts,
  resolveColorNode,
  rgbToHex,
  type ThemeColors,
  type XmlNode,
} from './pptx-xml.ts';

export const CANVAS_W = 1280;
export const CANVAS_H = 720;

export type Transform2d = {
  x: number;
  y: number;
  w: number;
  h: number;
  rotDeg?: number;
};

export type MediaAsset = {
  path: string;
  mime: string;
  bytes: Buffer;
};

export type EdgeBands = {
  topOccupied: number;
  bottomOccupied: number;
  leftOccupied: number;
  rightOccupied: number;
};

export type ExtractedChrome = {
  /** Best background solid colour (used for contrast calculation and fallback). */
  bgColor: string;
  /** Whether the visual chrome has non-trivial imagery or decorative shapes. */
  hasVisual: boolean;
  /** True when a full-canvas raster image (PNG/JPEG) forms the slide's background or full overlay. */
  hasFullCanvasRaster: boolean;
  /** Encoded image asset (`image/png` pass-through or `image/svg+xml` composite). */
  assetBytes: Buffer | null;
  assetMime: DeckTemplateAssetMime | null;
  /** Regions occupied by header/footer bars or side chrome, in 1280×720 px. */
  bands: EdgeBands;
};

type PngInfo = {
  width: number;
  height: number;
  hasAlpha: boolean;
  colorType: number;
  bitDepth: number;
};

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export function readPngInfo(bytes: Buffer): PngInfo | null {
  if (bytes.length < 29 || !bytes.subarray(0, 8).equals(PNG_SIG)) return null;
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  const bitDepth = bytes[24] ?? 8;
  const colorType = bytes[25] ?? 2;
  const hasAlpha = colorType === 4 || colorType === 6 || bytes.includes(Buffer.from('tRNS'));
  return { width, height, hasAlpha, colorType, bitDepth };
}

/** Reads width and height from a JPEG SOF0/SOF1/SOF2 header; returns null if not a standard JPEG. */
export function readJpegSize(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 9 <= bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) return null;
    const marker = bytes[offset++] ?? 0;
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.length) break;
    const segLen = bytes.readUInt16BE(offset);
    if (segLen < 2 || offset + segLen > bytes.length) break;
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && segLen >= 7) {
      const height = bytes.readUInt16BE(offset + 3);
      const width = bytes.readUInt16BE(offset + 5);
      if (width > 0 && height > 0) return { width, height };
      return null;
    }
    offset += segLen;
  }
  return null;
}

/**
 * Samples a PNG's alpha channel to find opaque top/bottom/left edge bands and dominant visible colour.
 * Handles 8-bit RGB/RGBA PNGs cleanly; returns null for exotic encodings so callers fall back safely.
 */
export function inspectPngVisual(bytes: Buffer): {
  info: PngInfo;
  bands: EdgeBands;
  dominantColor: string | null;
  isFullOpaque: boolean;
} | null {
  const info = readPngInfo(bytes);
  if (info === null || info.bitDepth !== 8 || (info.colorType !== 2 && info.colorType !== 6)) return null;
  if (info.width === 0 || info.height === 0 || info.width * info.height > 8_000_000) return null;

  const idatChunks: Buffer[] = [];
  let offset = 8;
  while (offset + 8 <= bytes.length) {
    const len = bytes.readUInt32BE(offset);
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    if (offset + 12 + len > bytes.length) break;
    if (type === 'IDAT') idatChunks.push(bytes.subarray(offset + 8, offset + 8 + len));
    offset += 12 + len;
  }
  if (idatChunks.length === 0) return null;

  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(idatChunks));
  } catch {
    return null;
  }

  const bpp = info.colorType === 6 ? 4 : 3;
  const stride = info.width * bpp;
  if (raw.length < (stride + 1) * info.height) return null;

  const prev = new Uint8Array(stride);
  const cur = new Uint8Array(stride);
  const rowOpaque = new Uint32Array(info.height);
  const colOpaque = new Uint32Array(info.width);
  const leftLimit = Math.floor(info.width * 0.12);
  const rightStart = Math.floor(info.width * 0.65);
  const stepX = Math.max(1, Math.floor(info.width / 160));
  const rightBins = Math.max(8, Math.min(32, Math.floor((info.width - rightStart) / stepX)));
  const rightBinR = new Float64Array(rightBins);
  const rightBinG = new Float64Array(rightBins);
  const rightBinB = new Float64Array(rightBins);
  const rightBinN = new Uint32Array(rightBins);
  let rSum = 0;
  let gSum = 0;
  let bSum = 0;
  let sampleCount = 0;
  let transparentPixels = 0;

  for (let y = 0; y < info.height; y++) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart] ?? 0;
    for (let i = 0; i < stride; i++) {
      const xByte = raw[rowStart + 1 + i] ?? 0;
      const a = i >= bpp ? (cur[i - bpp] ?? 0) : 0;
      const b = prev[i] ?? 0;
      const c = i >= bpp ? (prev[i - bpp] ?? 0) : 0;
      let val = xByte;
      if (filter === 1) val = (xByte + a) & 0xff;
      else if (filter === 2) val = (xByte + b) & 0xff;
      else if (filter === 3) val = (xByte + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        val = (xByte + pr) & 0xff;
      }
      cur[i] = val;
    }
    const inMidY = y >= info.height * 0.15 && y <= info.height * 0.85;
    // Scan left 12% edge at full 1px resolution so thin vertical accent stripes are never skipped.
    for (let x = 0; x < leftLimit; x++) {
      const p = x * bpp;
      const alpha = bpp === 4 ? (cur[p + 3] ?? 255) : 255;
      if (alpha > 32) colOpaque[x] = (colOpaque[x] ?? 0) + 1;
    }
    for (let x = 0; x < info.width; x += stepX) {
      const p = x * bpp;
      const alpha = bpp === 4 ? (cur[p + 3] ?? 255) : 255;
      if (alpha > 32) {
        rowOpaque[y] = (rowOpaque[y] ?? 0) + stepX;
        if (x >= leftLimit) colOpaque[x] = (colOpaque[x] ?? 0) + 1;
        // Sample the primary content area (excluding a possible right accent panel) for dominant background colour.
        if (inMidY && x >= info.width * 0.08 && x <= info.width * 0.62) {
          rSum += cur[p] ?? 0;
          gSum += cur[p + 1] ?? 0;
          bSum += cur[p + 2] ?? 0;
          sampleCount++;
        }
        if (inMidY && x >= rightStart) {
          const bin = Math.min(
            rightBins - 1,
            Math.floor(((x - rightStart) / Math.max(1, info.width - rightStart)) * rightBins),
          );
          rightBinR[bin] = (rightBinR[bin] ?? 0) + (cur[p] ?? 0);
          rightBinG[bin] = (rightBinG[bin] ?? 0) + (cur[p + 1] ?? 0);
          rightBinB[bin] = (rightBinB[bin] ?? 0) + (cur[p + 2] ?? 0);
          rightBinN[bin] = (rightBinN[bin] ?? 0) + 1;
        }
      } else {
        transparentPixels += stepX;
      }
    }
    prev.set(cur);
  }

  const totalSampled = Math.ceil(info.width / stepX) * info.height;
  const isFullOpaque = transparentPixels / Math.max(1, totalSampled) < 0.05;
  const domR = sampleCount > 0 ? rSum / sampleCount : 255;
  const domG = sampleCount > 0 ? gSum / sampleCount : 255;
  const domB = sampleCount > 0 ? bSum / sampleCount : 255;
  const dominantColor = sampleCount > 0 ? rgbToHex([domR, domG, domB]) : null;

  const bands: EdgeBands = { topOccupied: 0, bottomOccupied: 0, leftOccupied: 0, rightOccupied: 0 };
  if (!isFullOpaque) {
    const wideThreshold = info.width * 0.35;
    const topLimit = Math.floor(info.height * 0.28);
    const botLimit = Math.floor(info.height * 0.72);
    for (let y = 0; y < topLimit; y++) {
      if ((rowOpaque[y] ?? 0) >= wideThreshold) {
        bands.topOccupied = Math.max(bands.topOccupied, ((y + 1) / info.height) * CANVAS_H);
      }
    }
    for (let y = info.height - 1; y >= botLimit; y--) {
      if ((rowOpaque[y] ?? 0) >= wideThreshold) {
        bands.bottomOccupied = Math.max(bands.bottomOccupied, ((info.height - y) / info.height) * CANVAS_H);
      }
    }
    // Thin vertical accent bar along the left edge (like corporate cover blue/red stripes).
    for (let x = 0; x < leftLimit; x++) {
      if ((colOpaque[x] ?? 0) >= info.height * 0.25) {
        bands.leftOccupied = Math.max(bands.leftOccupied, ((x + 1) / info.width) * CANVAS_W);
      }
    }
  } else if (sampleCount > 0) {
    // Detect a contrasting solid colour panel along the right edge of opaque section/ending slides.
    let panelBins = 0;
    let seenNonEmpty = 0;
    for (let bin = rightBins - 1; bin >= 0; bin--) {
      const n = rightBinN[bin] ?? 0;
      if (n === 0) continue;
      seenNonEmpty++;
      const dr = (rightBinR[bin] ?? 0) / n - domR;
      const dg = (rightBinG[bin] ?? 0) / n - domG;
      const db = (rightBinB[bin] ?? 0) / n - domB;
      const dist = Math.hypot(dr, dg, db);
      if (dist >= 110) {
        panelBins = rightBins - bin;
      } else {
        break;
      }
    }
    if (seenNonEmpty > 0 && panelBins >= Math.max(2, Math.floor(rightBins * 0.12))) {
      const panelFrac = (panelBins / rightBins) * (1 - rightStart / info.width);
      bands.rightOccupied = Math.min(CANVAS_W * 0.32, Math.round(panelFrac * CANVAS_W));
    }
  }
  return { info, bands, dominantColor, isFullOpaque };
}

function escapeXml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function emuToPx(emu: number, slideExtentEmu: number, canvasPx: number): number {
  return (emu / slideExtentEmu) * canvasPx;
}

export type GroupTransform = {
  offX: number;
  offY: number;
  extW: number;
  extH: number;
  chOffX: number;
  chOffY: number;
  chExtW: number;
  chExtH: number;
};

/** Composes an inner `<p:grpSp>` transform through its parent group so arbitrarily nested groups stay aligned. */
export function composeGroupTransform(xfrm: XmlNode | undefined, parent?: GroupTransform): GroupTransform | undefined {
  if (xfrm === undefined) return parent;
  const off = child(xfrm, 'off');
  const ext = child(xfrm, 'ext');
  const chOff = child(xfrm, 'chOff');
  const chExt = child(xfrm, 'chExt');
  if (off === undefined || ext === undefined || chOff === undefined || chExt === undefined) return parent;
  let offX = Number(off.attrs.x);
  let offY = Number(off.attrs.y);
  let extW = Number(ext.attrs.cx);
  let extH = Number(ext.attrs.cy);
  const chOffX = Number(chOff.attrs.x);
  const chOffY = Number(chOff.attrs.y);
  const chExtW = Number(chExt.attrs.cx);
  const chExtH = Number(chExt.attrs.cy);
  if (![offX, offY, extW, extH, chOffX, chOffY, chExtW, chExtH].every(Number.isFinite)) return parent;
  if (parent !== undefined && parent.chExtW > 0 && parent.chExtH > 0) {
    offX = parent.offX + ((offX - parent.chOffX) / parent.chExtW) * parent.extW;
    offY = parent.offY + ((offY - parent.chOffY) / parent.chExtH) * parent.extH;
    extW = (extW / parent.chExtW) * parent.extW;
    extH = (extH / parent.chExtH) * parent.extH;
  }
  return { offX, offY, extW, extH, chOffX, chOffY, chExtW, chExtH };
}

export function readXfrm(
  xfrm: XmlNode | undefined,
  slideW: number,
  slideH: number,
  parent?: GroupTransform,
): Transform2d | null {
  if (xfrm === undefined) return null;
  const off = child(xfrm, 'off');
  const ext = child(xfrm, 'ext');
  if (off === undefined || ext === undefined) return null;
  let ox = Number(off.attrs.x);
  let oy = Number(off.attrs.y);
  let ew = Number(ext.attrs.cx);
  let eh = Number(ext.attrs.cy);
  if (![ox, oy, ew, eh].every(Number.isFinite)) return null;
  if (parent !== undefined && parent.chExtW > 0 && parent.chExtH > 0) {
    ox = parent.offX + ((ox - parent.chOffX) / parent.chExtW) * parent.extW;
    oy = parent.offY + ((oy - parent.chOffY) / parent.chExtH) * parent.extH;
    ew = (ew / parent.chExtW) * parent.extW;
    eh = (eh / parent.chExtH) * parent.extH;
  }
  const rotRaw = Number(xfrm.attrs.rot);
  const rotDeg = Number.isFinite(rotRaw) ? rotRaw / 60000 : undefined;
  return {
    x: emuToPx(ox, slideW, CANVAS_W),
    y: emuToPx(oy, slideH, CANVAS_H),
    w: emuToPx(ew, slideW, CANVAS_W),
    h: emuToPx(eh, slideH, CANVAS_H),
    ...(rotDeg !== undefined && Math.abs(rotDeg) > 0.1 ? { rotDeg } : {}),
  };
}

type SrcRect = { l: number; t: number; r: number; b: number };

type SvgRenderCtx = {
  defs: string[];
  elements: string[];
  gradSeq: number;
  clipSeq: number;
  bands: EdgeBands;
  singleFullPng: Buffer | null;
  hasFullCanvasRaster: boolean;
  elementCount: number;
  bgColor: string;
  bgFromImage: string | null;
};

function renderGradientDef(
  gradFill: XmlNode,
  themeColors: ThemeColors,
  ctx: SvgRenderCtx,
): { id: string; primaryColor: string } | null {
  const gsLst = child(gradFill, 'gsLst');
  const stops = children(gsLst, 'gs')
    .map((gs) => {
      const pos = Number(gs.attrs.pos) / 1000;
      const color = resolveColorNode(gs, themeColors);
      return color === null || !Number.isFinite(pos) ? null : { pos, hex: color.hex, alpha: color.alpha };
    })
    .filter((s): s is { pos: number; hex: string; alpha: number } => s !== null)
    .sort((a, b) => a.pos - b.pos);
  if (stops.length === 0) return null;

  const id = `g${++ctx.gradSeq}`;
  const lin = child(gradFill, 'lin');
  const angDeg = lin !== undefined && Number.isFinite(Number(lin.attrs.ang)) ? Number(lin.attrs.ang) / 60000 : 0;
  const rad = (angDeg * Math.PI) / 180;
  const x1 = (50 - Math.cos(rad) * 50).toFixed(1);
  const y1 = (50 - Math.sin(rad) * 50).toFixed(1);
  const x2 = (50 + Math.cos(rad) * 50).toFixed(1);
  const y2 = (50 + Math.sin(rad) * 50).toFixed(1);
  const stopTags = stops
    .map((s) => `<stop offset="${s.pos.toFixed(1)}%" stop-color="${s.hex}" stop-opacity="${s.alpha.toFixed(2)}"/>`)
    .join('');
  ctx.defs.push(
    `<linearGradient id="${id}" x1="${x1}%" y1="${y1}%" x2="${x2}%" y2="${y2}%">${stopTags}</linearGradient>`,
  );
  return { id, primaryColor: stops[0]?.hex ?? '#ffffff' };
}

function renderFill(
  props: XmlNode | undefined,
  themeColors: ThemeColors,
  ctx: SvgRenderCtx,
  styleRef?: XmlNode,
): { svgFill: string; opacity: number; solidHex: string | null } {
  if (props !== undefined && child(props, 'noFill') !== undefined) {
    return { svgFill: 'none', opacity: 1, solidHex: null };
  }
  if (props !== undefined) {
    const solid = child(props, 'solidFill');
    if (solid !== undefined) {
      const color = resolveColorNode(solid, themeColors);
      if (color !== null) return { svgFill: color.hex, opacity: color.alpha, solidHex: color.hex };
    }
    const grad = child(props, 'gradFill');
    if (grad !== undefined) {
      const def = renderGradientDef(grad, themeColors, ctx);
      if (def !== null) return { svgFill: `url(#${def.id})`, opacity: 1, solidHex: def.primaryColor };
    }
  }
  // PowerPoint shapes often inherit their fill or line colour from `<p:style><a:fillRef|lnRef>` when `idx > 0`.
  if (styleRef !== undefined && styleRef.attrs.idx !== '0') {
    const color = resolveColorNode(styleRef, themeColors);
    if (color !== null) return { svgFill: color.hex, opacity: color.alpha, solidHex: color.hex };
  }
  return { svgFill: 'none', opacity: 1, solidHex: null };
}

function resolveMedia(
  mediaByPath: ReadonlyMap<string, MediaAsset>,
  target: string | undefined,
): MediaAsset | undefined {
  if (target === undefined) return undefined;
  return mediaByPath.get(target) ?? mediaByPath.get(target.toLowerCase());
}

function readSrcRect(blipFill: XmlNode | undefined): SrcRect | null {
  const node = child(blipFill, 'srcRect');
  if (node === undefined) return null;
  const l = (Number(node.attrs.l) || 0) / 100000;
  const t = (Number(node.attrs.t) || 0) / 100000;
  const r = (Number(node.attrs.r) || 0) / 100000;
  const b = (Number(node.attrs.b) || 0) / 100000;
  if (Math.max(Math.abs(l), Math.abs(t), Math.abs(r), Math.abs(b)) < 0.005) return null;
  if (1 - l - r <= 0.02 || 1 - t - b <= 0.02) return null;
  return { l, t, r, b };
}

function resolveBlipMedia(
  blipFill: XmlNode | undefined,
  rels: ReadonlyMap<string, string>,
  mediaByPath: ReadonlyMap<string, MediaAsset>,
): { media: MediaAsset; srcRect: SrcRect | null } | null {
  if (blipFill === undefined) return null;
  const blip = child(blipFill, 'blip');
  if (blip === undefined) return null;
  const rId = blip.attrs.embed ?? blip.attrs['r:embed'];
  let media = rId !== undefined ? resolveMedia(mediaByPath, rels.get(rId)) : undefined;
  if (media === undefined) {
    // Fall back to Office 365 `<a14:svgBlip>` when the primary blip points to an unsupported format (e.g. EMF/WMF).
    const svgBlip = findDescendant(blip, 'svgBlip');
    const svgId = svgBlip?.attrs.embed ?? svgBlip?.attrs['r:embed'];
    if (svgId !== undefined) media = resolveMedia(mediaByPath, rels.get(svgId));
  }
  if (media === undefined) return null;
  return { media, srcRect: readSrcRect(blipFill) };
}

function recordShapeBand(box: Transform2d, bands: EdgeBands): void {
  if (box.w >= CANVAS_W * 0.45 && box.y < CANVAS_H * 0.25 && box.y + box.h <= CANVAS_H * 0.3) {
    bands.topOccupied = Math.max(bands.topOccupied, box.y + box.h);
  }
  if (box.w >= CANVAS_W * 0.45 && box.y >= CANVAS_H * 0.72) {
    bands.bottomOccupied = Math.max(bands.bottomOccupied, CANVAS_H - box.y);
  }
  if (box.h >= CANVAS_H * 0.25 && box.w <= CANVAS_W * 0.12 && box.x < CANVAS_W * 0.12) {
    bands.leftOccupied = Math.max(bands.leftOccupied, box.x + box.w);
  }
  if (box.h >= CANVAS_H * 0.5 && box.w <= CANVAS_W * 0.3 && box.x >= CANVAS_W * 0.68) {
    bands.rightOccupied = Math.max(bands.rightOccupied, CANVAS_W - box.x);
  }
}

function renderRasterBox(box: Transform2d, media: MediaAsset, srcRect: SrcRect | null, ctx: SvgRenderCtx): void {
  const inspected = media.mime === 'image/png' ? inspectPngVisual(media.bytes) : null;
  const jpegSize = media.mime === 'image/jpeg' ? readJpegSize(media.bytes) : null;
  const isFullCanvas = box.x <= 8 && box.y <= 8 && box.w >= CANVAS_W - 16 && box.h >= CANVAS_H - 16;
  if (isFullCanvas) ctx.hasFullCanvasRaster = true;

  const isWideBanner = !isFullCanvas && box.w >= CANVAS_W * 0.6 && box.h <= CANVAS_H * 0.35;
  const isVerticalStripe = !isFullCanvas && box.w <= CANVAS_W * 0.12 && box.h >= CANVAS_H * 0.25;

  let preserve = 'none';
  let ratioMismatch = false;
  if (srcRect === null && inspected !== null) {
    const imgRatio = inspected.info.width / Math.max(1, inspected.info.height);
    const boxRatio = box.w / Math.max(1, box.h);
    ratioMismatch = Math.abs(imgRatio - boxRatio) / Math.max(imgRatio, boxRatio) > 0.1;
    let topBand = inspected.bands.topOccupied;
    let bottomBand = inspected.bands.bottomOccupied;
    const leftBand = inspected.bands.leftOccupied;
    const rightBand = inspected.bands.rightOccupied;

    if (ratioMismatch) {
      if (isFullCanvas) {
        if (inspected.isFullOpaque) {
          preserve = 'xMidYMid slice';
        } else if (topBand > 0 && bottomBand === 0) {
          // Full-width transparent top banner (e.g. 4:3 corporate cover): fill 100% width anchored to top.
          preserve = 'xMidYMin slice';
          if (boxRatio > imgRatio) topBand *= boxRatio / imgRatio;
        } else if (bottomBand > 0 && topBand === 0) {
          // Full-width transparent footer bar: fill 100% width anchored to bottom.
          preserve = 'xMidYMax slice';
          if (boxRatio > imgRatio) bottomBand *= boxRatio / imgRatio;
        } else if (topBand > 0 && bottomBand > 0) {
          // Both top and bottom bars live in one PNG: stretch cleanly so neither bar is clipped off.
          preserve = 'none';
        } else {
          // Corner logo sheet (e.g. 4:3 transparent logo overlay): keep aspect ratio without stretching.
          preserve = 'xMinYMax meet';
        }
      } else if (isWideBanner || isVerticalStripe) {
        preserve = 'none';
      } else if (inspected.isFullOpaque) {
        preserve = 'xMidYMid slice';
      } else {
        const alignX = box.x + box.w / 2 > CANVAS_W / 2 ? 'xMax' : 'xMin';
        const alignY = box.y + box.h / 2 > CANVAS_H / 2 ? 'YMax' : 'YMin';
        preserve = `${alignX}${alignY} meet`;
      }
    }

    if (isFullCanvas) {
      if (inspected.isFullOpaque && inspected.dominantColor !== null) {
        ctx.bgColor = inspected.dominantColor;
        ctx.bgFromImage = inspected.dominantColor;
      }
      ctx.bands.topOccupied = Math.max(ctx.bands.topOccupied, Math.min(CANVAS_H * 0.35, topBand));
      ctx.bands.bottomOccupied = Math.max(ctx.bands.bottomOccupied, Math.min(CANVAS_H * 0.32, bottomBand));
      ctx.bands.leftOccupied = Math.max(ctx.bands.leftOccupied, leftBand);
      ctx.bands.rightOccupied = Math.max(ctx.bands.rightOccupied, rightBand);
    } else {
      recordShapeBand(box, ctx.bands);
    }

    // Pass through raw 16:9 PNG directly when it is the sole visual layer and matches aspect ratio.
    if (isFullCanvas && !ratioMismatch && ctx.elementCount === 0 && media.mime === 'image/png') {
      ctx.singleFullPng = media.bytes;
    } else {
      ctx.singleFullPng = null;
    }
  } else if (srcRect === null && jpegSize !== null) {
    ctx.singleFullPng = null;
    const imgRatio = jpegSize.width / Math.max(1, jpegSize.height);
    const boxRatio = box.w / Math.max(1, box.h);
    ratioMismatch = Math.abs(imgRatio - boxRatio) / Math.max(imgRatio, boxRatio) > 0.1;
    if (ratioMismatch && (isFullCanvas || (!isWideBanner && !isVerticalStripe))) {
      preserve = 'xMidYMid slice';
    }
    if (!isFullCanvas) recordShapeBand(box, ctx.bands);
  } else {
    ctx.singleFullPng = null;
    if (!isFullCanvas) recordShapeBand(box, ctx.bands);
  }

  const uri = `data:${media.mime};base64,${media.bytes.toString('base64')}`;
  const rot =
    box.rotDeg !== undefined
      ? ` transform="rotate(${box.rotDeg.toFixed(1)} ${(box.x + box.w / 2).toFixed(1)} ${(box.y + box.h / 2).toFixed(1)})"`
      : '';

  if (srcRect !== null) {
    const clipId = `c${++ctx.clipSeq}`;
    ctx.defs.push(
      `<clipPath id="${clipId}"><rect x="${box.x.toFixed(1)}" y="${box.y.toFixed(1)}" width="${box.w.toFixed(1)}" height="${box.h.toFixed(1)}"/></clipPath>`,
    );
    const visW = 1 - srcRect.l - srcRect.r;
    const visH = 1 - srcRect.t - srcRect.b;
    const imgW = box.w / visW;
    const imgH = box.h / visH;
    const imgX = box.x - srcRect.l * imgW;
    const imgY = box.y - srcRect.t * imgH;
    ctx.elements.push(
      `<g clip-path="url(#${clipId})"${rot}><image href="${uri}" x="${imgX.toFixed(1)}" y="${imgY.toFixed(1)}" width="${imgW.toFixed(1)}" height="${imgH.toFixed(1)}" preserveAspectRatio="none"/></g>`,
    );
  } else {
    ctx.elements.push(
      `<image href="${uri}" x="${box.x.toFixed(1)}" y="${box.y.toFixed(1)}" width="${box.w.toFixed(1)}" height="${box.h.toFixed(1)}" preserveAspectRatio="${preserve}"${rot}/>`,
    );
  }
  ctx.elementCount++;
}

export type LayerInput = {
  root: XmlNode;
  rels: ReadonlyMap<string, string>;
  /** True for an actual sample slide: exclude text-bearing shapes that look like business content. */
  isSampleSlide: boolean;
  /** True when a child layout/slide sets `showMasterSp="0"`: still allow `<p:bg>` fallback, skip `<p:spTree>`. */
  skipShapes?: boolean;
  /** Optional set of shape names/ids already recognized as sample content boxes (to strip cleanly). */
  contentShapeIds?: ReadonlySet<string>;
};

/**
 * Extracts background + decorative pictures/shapes across an ordered inheritance chain
 * (`slideMaster -> slideLayout -> optional sample slide`) into a clean 1280×720 chrome asset.
 */
export function extractChromeFromLayers(
  layers: readonly LayerInput[],
  mediaByPath: ReadonlyMap<string, MediaAsset>,
  themeColors: ThemeColors,
  slideW: number,
  slideH: number,
): ExtractedChrome {
  const ctx: SvgRenderCtx = {
    defs: [],
    elements: [],
    gradSeq: 0,
    clipSeq: 0,
    bands: { topOccupied: 0, bottomOccupied: 0, leftOccupied: 0, rightOccupied: 0 },
    singleFullPng: null,
    hasFullCanvasRaster: false,
    elementCount: 0,
    bgColor: themeColors.lt1 ?? '#ffffff',
    bgFromImage: null,
  };

  // 1. Background: walk from most specific layer (slide -> layout -> master) until a `<p:bg>` is found.
  for (let i = layers.length - 1; i >= 0; i--) {
    const layer = layers[i];
    if (layer === undefined) continue;
    const cSld = child(layer.root, 'cSld');
    const bg = child(cSld, 'bg');
    if (bg === undefined) continue;
    const bgPr = child(bg, 'bgPr');
    const bgRef = child(bg, 'bgRef');
    if (bgPr !== undefined) {
      const resolvedBg = resolveBlipMedia(child(bgPr, 'blipFill'), layer.rels, mediaByPath);
      if (resolvedBg !== null) {
        renderRasterBox({ x: 0, y: 0, w: CANVAS_W, h: CANVAS_H }, resolvedBg.media, resolvedBg.srcRect, ctx);
        break;
      }
      const fill = renderFill(bgPr, themeColors, ctx);
      if (fill.svgFill !== 'none') {
        if (fill.solidHex !== null) ctx.bgColor = fill.solidHex;
        ctx.elements.push(
          `<rect x="0" y="0" width="${CANVAS_W}" height="${CANVAS_H}" fill="${fill.svgFill}" fill-opacity="${fill.opacity.toFixed(2)}"/>`,
        );
        ctx.elementCount++;
        break;
      }
    } else if (bgRef !== undefined) {
      const color = resolveColorNode(bgRef, themeColors);
      if (color !== null) {
        ctx.bgColor = color.hex;
        ctx.elements.push(`<rect x="0" y="0" width="${CANVAS_W}" height="${CANVAS_H}" fill="${color.hex}"/>`);
        ctx.elementCount++;
        break;
      }
    }
  }

  // 2. Decorative pictures and shapes back-to-front (master -> layout -> sample slide).
  const walkTree = (container: XmlNode | undefined, layer: LayerInput, groupCtx?: GroupTransform): void => {
    if (container === undefined) return;
    for (const node of container.children) {
      if (node.tag === 'AlternateContent') {
        // Prefer standard OOXML `<mc:Fallback>` (PNG/vector shapes) over Office-extension `<mc:Choice>`.
        const branch = child(node, 'Fallback') ?? child(node, 'Choice');
        walkTree(branch, layer, groupCtx);
        continue;
      }

      if (node.tag === 'grpSp') {
        const grpPr = child(node, 'grpSpPr');
        const nextGroup = composeGroupTransform(child(grpPr, 'xfrm'), groupCtx);
        walkTree(node, layer, nextGroup);
        continue;
      }

      if (node.tag === 'pic') {
        const nvPicPr = child(node, 'nvPicPr');
        const nvPr = child(nvPicPr, 'nvPr');
        if (child(nvPr, 'ph') !== undefined) continue; // Placeholder image slot, not chrome.
        const spPr = child(node, 'spPr');
        const box = readXfrm(child(spPr, 'xfrm'), slideW, slideH, groupCtx);
        const resolved = resolveBlipMedia(child(node, 'blipFill'), layer.rels, mediaByPath);
        if (box === null || resolved === null || box.w <= 1 || box.h <= 1) continue;
        renderRasterBox(box, resolved.media, resolved.srcRect, ctx);
        continue;
      }

      if (node.tag === 'cxnSp') {
        const spPr = child(node, 'spPr');
        const box = readXfrm(child(spPr, 'xfrm'), slideW, slideH, groupCtx);
        if (box === null || (box.w <= 0.5 && box.h <= 0.5)) continue;
        const ln = child(spPr, 'ln');
        const styleNode = child(node, 'style');
        const lnFill = renderFill(ln, themeColors, ctx, child(styleNode, 'lnRef'));
        if (lnFill.svgFill === 'none') continue;
        const lnWidth = Number(ln?.attrs.w);
        const strokeW = Number.isFinite(lnWidth) && lnWidth > 0 ? Math.max(1.5, emuToPx(lnWidth, slideW, CANVAS_W)) : 2;
        ctx.singleFullPng = null;
        const rot =
          box.rotDeg !== undefined
            ? ` transform="rotate(${box.rotDeg.toFixed(1)} ${(box.x + box.w / 2).toFixed(1)} ${(box.y + box.h / 2).toFixed(1)})"`
            : '';
        ctx.elements.push(
          `<line x1="${box.x.toFixed(1)}" y1="${box.y.toFixed(1)}" x2="${(box.x + box.w).toFixed(1)}" y2="${(box.y + box.h).toFixed(1)}" stroke="${lnFill.svgFill}" stroke-width="${strokeW.toFixed(1)}" stroke-opacity="${lnFill.opacity.toFixed(2)}"${rot}/>`,
        );
        ctx.elementCount++;
        recordShapeBand(box, ctx.bands);
        continue;
      }

      if (node.tag === 'sp') {
        const nvSpPr = child(node, 'nvSpPr');
        const cNvPr = child(nvSpPr, 'cNvPr');
        const nvPr = child(nvSpPr, 'nvPr');
        if (child(nvPr, 'ph') !== undefined) continue; // Placeholders hold generated content, never chrome.
        const shapeId = cNvPr?.attrs.id ?? '';
        if (layer.contentShapeIds?.has(shapeId)) continue;

        const spPr = child(node, 'spPr');
        const box = readXfrm(child(spPr, 'xfrm'), slideW, slideH, groupCtx);
        if (box === null || (box.w <= 0.5 && box.h <= 0.5)) continue;

        // Picture-filled decorative shape (`<p:spPr><a:blipFill>`) — common for brand headers/footers.
        const spBlip = resolveBlipMedia(child(spPr, 'blipFill'), layer.rels, mediaByPath);
        if (spBlip !== null && box.w > 1 && box.h > 1) {
          renderRasterBox(box, spBlip.media, spBlip.srcRect, ctx);
          continue;
        }

        const texts = paragraphTexts(child(node, 'txBody'));
        const styleNode = child(node, 'style');
        const fill = renderFill(spPr, themeColors, ctx, child(styleNode, 'fillRef'));
        const ln = child(spPr, 'ln');
        const lnFill = renderFill(ln, themeColors, ctx, child(styleNode, 'lnRef'));
        const lnWidth = Number(ln?.attrs.w);
        const strokeW =
          Number.isFinite(lnWidth) && lnWidth > 0
            ? Math.max(1, emuToPx(lnWidth, slideW, CANVAS_W))
            : lnFill.svgFill !== 'none' && child(styleNode, 'lnRef')?.attrs.idx !== '0'
              ? 1.5
              : 0;

        // On sample slides, only keep filled text badges located in top/bottom header/footer edge bands
        // so mid-slide filled KPI or content cards (e.g. "Revenue +20%") are always stripped cleanly.
        if (layer.isSampleSlide && texts.length > 0) {
          const inEdgeBand = box.y + box.h <= CANVAS_H * 0.28 || box.y >= CANVAS_H * 0.72;
          const isStaticBadge = inEdgeBand && fill.svgFill !== 'none' && texts.join('').length <= 24 && box.h <= 120;
          if (!isStaticBadge) continue;
        }
        const hasShapeChrome = fill.svgFill !== 'none' || (lnFill.svgFill !== 'none' && strokeW > 0);
        // Never bake un-filled text boxes (e.g. layout-level "感谢聆听 / Thanks" placeholders) into SVG chrome.
        if (!hasShapeChrome) continue;

        ctx.singleFullPng = null;
        const prst = child(spPr, 'prstGeom')?.attrs.prst ?? 'rect';
        const rot =
          box.rotDeg !== undefined
            ? ` transform="rotate(${box.rotDeg.toFixed(1)} ${(box.x + box.w / 2).toFixed(1)} ${(box.y + box.h / 2).toFixed(1)})"`
            : '';
        const strokeAttrs =
          lnFill.svgFill !== 'none' && strokeW > 0
            ? ` stroke="${lnFill.svgFill}" stroke-width="${strokeW.toFixed(1)}" stroke-opacity="${lnFill.opacity.toFixed(2)}"`
            : '';

        if (prst === 'line' || box.h <= 1.5 || box.w <= 1.5) {
          const color = lnFill.svgFill !== 'none' ? lnFill.svgFill : fill.svgFill;
          if (color !== 'none') {
            const w = Math.max(1.5, strokeW, Math.min(box.w, box.h));
            ctx.elements.push(
              `<line x1="${box.x.toFixed(1)}" y1="${box.y.toFixed(1)}" x2="${(box.x + box.w).toFixed(1)}" y2="${(box.y + box.h).toFixed(1)}" stroke="${color}" stroke-width="${w.toFixed(1)}"${rot}/>`,
            );
            ctx.elementCount++;
            recordShapeBand(box, ctx.bands);
          }
        } else if (prst === 'ellipse') {
          ctx.elements.push(
            `<ellipse cx="${(box.x + box.w / 2).toFixed(1)}" cy="${(box.y + box.h / 2).toFixed(1)}" rx="${(box.w / 2).toFixed(1)}" ry="${(box.h / 2).toFixed(1)}" fill="${fill.svgFill}" fill-opacity="${fill.opacity.toFixed(2)}"${strokeAttrs}${rot}/>`,
          );
          ctx.elementCount++;
        } else {
          const rx = prst === 'roundRect' ? Math.min(18, Math.min(box.w, box.h) * 0.2) : 0;
          ctx.elements.push(
            `<rect x="${box.x.toFixed(1)}" y="${box.y.toFixed(1)}" width="${box.w.toFixed(1)}" height="${box.h.toFixed(1)}"${rx > 0 ? ` rx="${rx.toFixed(1)}"` : ''} fill="${fill.svgFill}" fill-opacity="${fill.opacity.toFixed(2)}"${strokeAttrs}${rot}/>`,
          );
          ctx.elementCount++;
          recordShapeBand(box, ctx.bands);
          // Full-canvas decorative background rectangle updates the effective background colour.
          if (box.x <= 8 && box.y <= 8 && box.w >= CANVAS_W - 16 && box.h >= CANVAS_H - 16 && fill.solidHex !== null) {
            ctx.bgColor = fill.solidHex;
          }
        }

        // Preserve compact brand slogans inside filled chrome bars (e.g. footer bar / top banner badge).
        if (texts.length > 0 && box.h <= 120 && texts.join(' ').length <= 36) {
          const label = texts.join(' ');
          const runPr = findDescendant(child(node, 'txBody'), 'rPr');
          const textColor =
            resolveColorNode(child(runPr, 'solidFill'), themeColors)?.hex ??
            (fill.solidHex !== null && hexToRgb(fill.solidHex)[0] < 160 ? '#ffffff' : '#17233c');
          const szRaw = Number(runPr?.attrs.sz);
          const fontSize =
            Number.isFinite(szRaw) && szRaw > 0 ? Math.max(12, Math.min(36, (szRaw / 100) * (96 / 72))) : 16;
          ctx.elements.push(
            `<text x="${(box.x + box.w / 2).toFixed(1)}" y="${(box.y + box.h / 2 + fontSize * 0.35).toFixed(1)}" text-anchor="middle" fill="${textColor}" font-size="${fontSize.toFixed(1)}" font-family="-apple-system, BlinkMacSystemFont, PingFang SC, Microsoft YaHei, sans-serif">${escapeXml(label)}</text>`,
          );
        }
      }
    }
  };

  for (const layer of layers) {
    if (layer.skipShapes) continue;
    const spTree = child(child(layer.root, 'cSld'), 'spTree');
    walkTree(spTree, layer);
  }

  if (ctx.elementCount === 0) {
    return {
      bgColor: ctx.bgColor,
      hasVisual: false,
      hasFullCanvasRaster: false,
      assetBytes: null,
      assetMime: null,
      bands: ctx.bands,
    };
  }

  if (ctx.singleFullPng !== null) {
    return {
      bgColor: ctx.bgColor,
      hasVisual: true,
      hasFullCanvasRaster: true,
      assetBytes: ctx.singleFullPng,
      assetMime: 'image/png',
      bands: ctx.bands,
    };
  }

  const defsTag = ctx.defs.length > 0 ? `<defs>${ctx.defs.join('')}</defs>` : '';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${CANVAS_W} ${CANVAS_H}" width="${CANVAS_W}" height="${CANVAS_H}">${defsTag}${ctx.elements.join('')}</svg>`;
  return {
    bgColor: ctx.bgColor,
    hasVisual: true,
    hasFullCanvasRaster: ctx.hasFullCanvasRaster,
    assetBytes: Buffer.from(svg, 'utf8'),
    assetMime: 'image/svg+xml',
    bands: ctx.bands,
  };
}
