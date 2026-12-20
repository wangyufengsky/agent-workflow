import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import {
  AppError,
  DECK_TEMPLATE_BYTES_MAX,
  DECK_TEMPLATE_MAX_CANDIDATES,
  DECK_TEMPLATE_NAME_MAX_CHARS,
  DECK_TEMPLATE_UNZIPPED_BYTES_MAX,
  type DeckTemplateAssetMime,
  type DeckTemplateAssignments,
  type DeckTemplateCandidateDTO,
  type DeckTemplatePalette,
  type DeckTemplateParseResultDTO,
  type DeckTemplateRect,
  DeckTemplateRole,
  type DeckTemplateRoleSpec,
  ErrorCode,
} from '@aw/shared';
import JSZip from 'jszip';
import {
  CANVAS_H,
  CANVAS_W,
  composeGroupTransform,
  type EdgeBands,
  extractChromeFromLayers,
  type GroupTransform,
  type MediaAsset,
  readXfrm,
} from './pptx-chrome.ts';
import {
  allText,
  child,
  children,
  colorSpread,
  contrastRatio,
  derivePalette,
  ensureContrast,
  findAllDescendants,
  findDescendant,
  isDarkColor,
  mixHex,
  paragraphTexts,
  parseThemeColors,
  parseXml,
  resolveColorNode,
  type ThemeColors,
  type XmlNode,
} from './pptx-xml.ts';

export type ParsedCandidateAsset = {
  bytes: Buffer;
  mime: DeckTemplateAssetMime;
};

export type ParsedTemplateDraft = {
  result: Omit<DeckTemplateParseResultDTO, 'draftId'>;
  assets: Map<string, ParsedCandidateAsset>;
};

const MEDIA_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};

const COVER_RE = /封面|首页|标题幻灯片|主标题|cover|title\s*slide|front/i;
const SECTION_RE = /章节|过渡|分标题|目录|分隔|section|divider|chapter|part/i;
const CONTENT_RE = /标题和内容|正文|内容|讲解|两栏|对比|content|body|bullet|obj|text/i;
const ENDING_RE = /尾页|封底|结束|致谢|谢谢|感谢|敬请|ending|closing|thank|back\s*cover|q\s*&\s*a/i;
const ENDING_TEXT_RE = /谢谢|感谢聆听|感谢观看|敬请指正|请多指教|thank\s*you|thanks|q\s*&\s*a|the\s+end|结束/i;

const DEFAULT_EMU_W = 12_192_000;
const DEFAULT_EMU_H = 6_858_000;

function resolveRelPath(baseFile: string, target: string): string {
  const normalized = target.replaceAll('\\', '/');
  if (normalized.startsWith('/')) return normalized.slice(1);
  return posix.normalize(posix.join(posix.dirname(baseFile), normalized));
}

function relsPathOf(partPath: string): string {
  return posix.join(posix.dirname(partPath), '_rels', `${posix.basename(partPath)}.rels`);
}

function parseRels(relsXml: string | null, partPath: string): Map<string, string> {
  const map = new Map<string, string>();
  if (relsXml === null) return map;
  const root = parseXml(relsXml);
  for (const rel of children(root, 'Relationship')) {
    const id = rel.attrs.Id;
    const target = rel.attrs.Target;
    if (id !== undefined && target !== undefined && rel.attrs.TargetMode !== 'External') {
      map.set(id, resolveRelPath(partPath, target));
    }
  }
  return map;
}

type TextBoxInfo = {
  shapeId: string;
  phType: string | null;
  box: DeckTemplateRect;
  text: string;
  fontSizePx: number | null;
  color: string | null;
  align: 'left' | 'center' | null;
};

function clampRect(r: DeckTemplateRect): DeckTemplateRect {
  const x = Math.max(0, Math.min(CANVAS_W - 80, Math.round(r.x)));
  const y = Math.max(0, Math.min(CANVAS_H - 40, Math.round(r.y)));
  const w = Math.max(80, Math.min(CANVAS_W - x, Math.round(r.w)));
  const h = Math.max(40, Math.min(CANVAS_H - y, Math.round(r.h)));
  return { x, y, w, h };
}

function hasShapeDecorativeFill(node: XmlNode, spPr: XmlNode | undefined): boolean {
  if (spPr !== undefined && child(spPr, 'noFill') !== undefined) return false;
  if (
    spPr !== undefined &&
    (child(spPr, 'solidFill') !== undefined ||
      child(spPr, 'gradFill') !== undefined ||
      child(spPr, 'blipFill') !== undefined)
  ) {
    return true;
  }
  const fillRef = child(child(node, 'style'), 'fillRef');
  return fillRef !== undefined && fillRef.attrs.idx !== '0' && fillRef.children.length > 0;
}

function extractTextBoxes(
  root: XmlNode,
  themeColors: ThemeColors,
  slideW: number,
  slideH: number,
): { boxes: TextBoxInfo[]; accentCandidates: string[]; hasTable: boolean; hasEditableText: boolean } {
  const spTree = child(child(root, 'cSld'), 'spTree');
  const boxes: TextBoxInfo[] = [];
  const accentCandidates: string[] = [];
  let hasTable = false;
  let hasEditableText = false;

  const inspectFillAccent = (container: XmlNode | undefined) => {
    const color = resolveColorNode(child(container, 'solidFill'), themeColors)?.hex;
    if (color === undefined) return;
    // Ignore near-white and near-black greys when hunting for brand accent colours.
    if (colorSpread(color) >= 38) accentCandidates.push(color);
  };

  const walk = (container: XmlNode | undefined, groupCtx?: GroupTransform): void => {
    if (container === undefined) return;
    for (const node of container.children) {
      if (node.tag === 'AlternateContent') {
        walk(child(node, 'Fallback') ?? child(node, 'Choice'), groupCtx);
        continue;
      }
      if (node.tag === 'grpSp') {
        const nextGroup = composeGroupTransform(child(child(node, 'grpSpPr'), 'xfrm'), groupCtx);
        walk(node, nextGroup);
        continue;
      }
      if (node.tag === 'graphicFrame') {
        if (findDescendant(node, 'tbl') !== undefined) {
          hasTable = true;
          for (const tcPr of findAllDescendants(node, 'tcPr')) inspectFillAccent(tcPr);
        }
        continue;
      }
      if (node.tag !== 'sp') continue;
      const nvSpPr = child(node, 'nvSpPr');
      const cNvPr = child(nvSpPr, 'cNvPr');
      const ph = child(child(nvSpPr, 'nvPr'), 'ph');
      const phType = ph === undefined ? null : (ph.attrs.type ?? 'body');
      const spPr = child(node, 'spPr');
      inspectFillAccent(spPr);
      const styleFill = child(child(node, 'style'), 'fillRef');
      if (styleFill !== undefined && styleFill.attrs.idx !== '0') {
        const styleHex = resolveColorNode(styleFill, themeColors)?.hex;
        if (styleHex !== undefined && colorSpread(styleHex) >= 38) accentCandidates.push(styleHex);
      }
      const rawBox = readXfrm(child(spPr, 'xfrm'), slideW, slideH, groupCtx);
      const txBody = child(node, 'txBody');
      const lines = paragraphTexts(txBody);
      const text = lines.join('\n');

      // Weight explicit run colours by character count so a single highlighted keyword doesn't colour the entire box.
      let firstSize: number | null = null;
      let firstAlign: 'left' | 'center' | null = null;
      const colorWeights = new Map<string, number>();
      let totalChars = 0;

      for (const p of findAllDescendants(txBody, 'p')) {
        const algn = child(p, 'pPr')?.attrs.algn;
        if (firstAlign === null && (algn === 'ctr' || algn === 'l')) {
          firstAlign = algn === 'ctr' ? 'center' : 'left';
        }
        for (const r of children(p, 'r')) {
          const rPr = child(r, 'rPr');
          const runText = allText(r).trim();
          const weight = Math.max(1, runText.length);
          totalChars += weight;
          if (rPr !== undefined) {
            const sz = Number(rPr.attrs.sz);
            if (firstSize === null && Number.isFinite(sz) && sz > 0) {
              firstSize = Math.round((sz / 100) * (96 / 72));
            }
            const c = resolveColorNode(child(rPr, 'solidFill'), themeColors)?.hex ?? null;
            if (c !== null) {
              colorWeights.set(c, (colorWeights.get(c) ?? 0) + weight);
              if (rPr.attrs.b === '1') inspectFillAccent(rPr);
            }
          }
        }
      }

      let majorityColor: string | null = null;
      if (totalChars > 0) {
        const top = [...colorWeights.entries()].sort((a, b) => b[1] - a[1])[0];
        if (top !== undefined && top[1] / totalChars >= 0.5) majorityColor = top[0];
      }
      if (firstSize === null || majorityColor === null) {
        const defRPr = findDescendant(child(txBody, 'lstStyle'), 'defRPr');
        if (firstSize === null) {
          const sz = Number(defRPr?.attrs.sz);
          if (Number.isFinite(sz) && sz > 0) firstSize = Math.round((sz / 100) * (96 / 72));
        }
        if (majorityColor === null && totalChars === 0) {
          majorityColor = resolveColorNode(child(defRPr, 'solidFill'), themeColors)?.hex ?? null;
        }
      }

      // Record editable placeholders/text even when `<a:xfrm>` is omitted and inherited from the slide layout.
      const isNonContentPh = phType === 'dt' || phType === 'ftr' || phType === 'sldNum';
      const isEdgeBrandBar =
        phType === null &&
        rawBox !== null &&
        hasShapeDecorativeFill(node, spPr) &&
        (rawBox.y + rawBox.h <= CANVAS_H * 0.28 || rawBox.y >= CANVAS_H * 0.72) &&
        (rawBox.w >= CANVAS_W * 0.45 || (text.length <= 24 && rawBox.h <= 120));

      if (!isNonContentPh && !isEdgeBrandBar && (phType !== null || text.length > 0)) {
        hasEditableText = true;
      }

      if (rawBox !== null && (phType !== null || text.length > 0)) {
        // Skip tiny footer/date/slide-number placeholders.
        if (isNonContentPh) continue;
        // Keep filled top/bottom edge brand banners and edge badges in chrome; mid-slide filled cards stay strippable.
        if (isEdgeBrandBar) continue;
        boxes.push({
          shapeId: cNvPr?.attrs.id ?? '',
          phType,
          box: clampRect({ x: rawBox.x, y: rawBox.y, w: rawBox.w, h: rawBox.h }),
          text,
          fontSizePx: firstSize,
          color: majorityColor,
          align: firstAlign,
        });
      }
    }
  };

  walk(spTree);
  return { boxes, accentCandidates, hasTable, hasEditableText };
}

function buildRoleSpec(params: {
  roleHint: DeckTemplateRole;
  bgColor: string;
  bands: EdgeBands;
  boxes: readonly TextBoxInfo[];
  hasEditableText: boolean;
  palette: DeckTemplatePalette;
  hasImage: boolean;
  hasFullCanvasRaster: boolean;
  imageMime: DeckTemplateAssetMime | null;
  sourceLabel: string;
}): DeckTemplateRoleSpec {
  const {
    roleHint,
    bgColor,
    bands,
    boxes,
    hasEditableText,
    palette,
    hasImage,
    hasFullCanvasRaster,
    imageMime,
    sourceLabel,
  } = params;
  const darkBg = isDarkColor(bgColor);

  // Pick the most prominent title & subtitle boxes from OOXML placeholders or sample text shapes.
  const sortedBySize = [...boxes].sort((a, b) => (b.fontSizePx ?? 0) - (a.fontSizePx ?? 0) || a.box.y - b.box.y);
  const titleCandidate =
    boxes.find((b) => b.phType === 'ctrTitle' || b.phType === 'title') ??
    sortedBySize.find((b) => b.box.w >= 260 && b.text.length > 0) ??
    sortedBySize[0];
  const subtitleCandidate =
    boxes.find((b) => b.phType === 'subTitle') ??
    boxes.find(
      (b) =>
        b !== titleCandidate &&
        titleCandidate !== undefined &&
        b.box.y >= titleCandidate.box.y + 40 &&
        b.box.w >= 240 &&
        (b.fontSizePx ?? 26) <= (titleCandidate.fontSizePx ?? 48),
    );
  const bodyCandidate = boxes.find((b) => b.phType === 'body' || b.phType === 'obj');

  // Safe margins derived from detected top/bottom/left/right chrome bands.
  const safeTop = Math.max(64, Math.min(240, Math.round(bands.topOccupied + 24)));
  const safeBottom = Math.max(56, Math.min(180, Math.round(bands.bottomOccupied + 26)));
  const safeLeft = bands.leftOccupied > 0 ? Math.max(100, Math.min(200, Math.round(bands.leftOccupied + 48))) : 88;
  const safeRight = bands.rightOccupied > 0 ? Math.max(100, Math.min(340, Math.round(bands.rightOccupied + 40))) : 88;

  let frame: DeckTemplateRect;
  if (roleHint === DeckTemplateRole.Content) {
    const fx = bodyCandidate !== undefined ? Math.max(safeLeft, Math.min(140, bodyCandidate.box.x)) : safeLeft;
    const fy = Math.min(140, safeTop);
    const fw = Math.min(CANVAS_W - fx - safeRight, CANVAS_W - 2 * Math.min(fx, safeRight));
    const fh = CANVAS_H - fy - safeBottom;
    frame = clampRect({ x: fx, y: fy, w: Math.max(760, fw), h: Math.max(400, fh) });
  } else {
    frame = clampRect({
      x: safeLeft,
      y: safeTop,
      w: Math.max(600, CANVAS_W - safeLeft - safeRight),
      h: Math.max(360, CANVAS_H - safeTop - safeBottom),
    });
  }

  const align = titleCandidate?.align ?? 'left';
  const maxHeroW = Math.max(480, CANVAS_W - safeLeft - safeRight);

  let titleBox: DeckTemplateRect | undefined;
  let subtitleBox: DeckTemplateRect | undefined;
  if (roleHint !== DeckTemplateRole.Content) {
    if (titleCandidate !== undefined && titleCandidate.box.w >= 320 && titleCandidate.box.y < CANVAS_H - 120) {
      const targetW = Math.min(maxHeroW, Math.max(560, titleCandidate.box.w));
      const targetX =
        align === 'center'
          ? Math.round(safeLeft + Math.max(0, (maxHeroW - targetW) / 2))
          : Math.max(safeLeft, Math.min(safeLeft + 160, titleCandidate.box.x));
      const clampedW = Math.min(CANVAS_W - targetX - safeRight, targetW);
      titleBox = clampRect({
        x: targetX,
        y: Math.max(roleHint === DeckTemplateRole.Cover ? Math.max(safeTop, 160) : 72, titleCandidate.box.y),
        w: Math.max(480, clampedW),
        h: Math.max(120, Math.min(220, titleCandidate.box.h)),
      });
    }
    if (subtitleCandidate !== undefined && subtitleCandidate.box.w >= 260) {
      const subY = Math.max((titleBox?.y ?? 200) + (titleBox?.h ?? 140) + 20, subtitleCandidate.box.y);
      const maxSubH = Math.max(48, CANVAS_H - safeBottom - subY);
      if (align === 'center' && titleBox !== undefined) {
        // Keep centered subtitle aligned to the exact same horizontal axis and width as the title.
        subtitleBox = clampRect({
          x: titleBox.x,
          y: subY,
          w: titleBox.w,
          h: Math.min(maxSubH, Math.max(48, Math.min(140, subtitleCandidate.box.h))),
        });
      } else {
        const rawSubX = Math.max(safeLeft, subtitleCandidate.box.x);
        const subX = titleBox !== undefined && Math.abs(rawSubX - titleBox.x) <= 80 ? titleBox.x : rawSubX;
        const maxSubW = Math.max(440, CANVAS_W - subX - safeRight);
        const targetSubW = Math.min(maxSubW, Math.max(titleBox?.w ?? 560, subtitleCandidate.box.w));
        subtitleBox = clampRect({
          x: subX,
          y: subY,
          w: targetSubW,
          h: Math.min(maxSubH, Math.max(48, Math.min(140, subtitleCandidate.box.h))),
        });
      }
    }
  }

  // Keep content body ink neutral; never let a saturated highlight (e.g. red title) tint every bullet red.
  const neutralBodyInk =
    bodyCandidate?.color !== null && bodyCandidate?.color !== undefined && colorSpread(bodyCandidate.color) < 75
      ? bodyCandidate.color
      : undefined;
  const candidateTitleInk =
    titleCandidate?.color !== null &&
    titleCandidate?.color !== undefined &&
    (darkBg || colorSpread(titleCandidate.color) < 95)
      ? titleCandidate.color
      : undefined;
  const rawInk =
    roleHint === DeckTemplateRole.Content
      ? (neutralBodyInk ?? (darkBg ? '#ffffff' : palette.ink))
      : (candidateTitleInk ?? (darkBg ? '#ffffff' : palette.ink));
  const ink = ensureContrast(rawInk, bgColor, 4.5);
  const candidateSubInk =
    subtitleCandidate?.color !== null &&
    subtitleCandidate?.color !== undefined &&
    (darkBg || colorSpread(subtitleCandidate.color) < 85)
      ? subtitleCandidate.color
      : undefined;
  const rawSub = candidateSubInk ?? (darkBg ? mixHex(ink, bgColor, 0.16) : palette.sub);
  const sub = ensureContrast(rawSub, bgColor, 4.5);
  const accent = darkBg
    ? contrastRatio(palette.accent, bgColor) >= 4.5
      ? palette.accent
      : '#ffffff'
    : ensureContrast(palette.accent, bgColor, 4.5);

  const rawTitleSize = titleCandidate?.fontSizePx;
  const titleSize =
    rawTitleSize !== null && rawTitleSize !== undefined
      ? Math.max(32, Math.min(72, rawTitleSize))
      : roleHint === DeckTemplateRole.Content
        ? 44
        : 58;
  const rawSubSize = subtitleCandidate?.fontSizePx;
  const subtitleSize = rawSubSize !== null && rawSubSize !== undefined ? Math.max(20, Math.min(36, rawSubSize)) : 28;
  // A full-bleed raster ending slide with no local or layout-inherited editable text/placeholders carries baked-in art.
  const staticVisual =
    roleHint === DeckTemplateRole.Ending && hasFullCanvasRaster && boxes.length === 0 && !hasEditableText;

  return {
    frame,
    ...(titleBox !== undefined ? { titleBox } : {}),
    ...(subtitleBox !== undefined ? { subtitleBox } : {}),
    bg: bgColor,
    ink,
    sub,
    accent,
    titleSize,
    subtitleSize,
    align,
    ...(staticVisual ? { staticVisual: true } : {}),
    hasImage,
    ...(imageMime !== null ? { imageMime } : {}),
    sourceLabel: sourceLabel.slice(0, 120),
  };
}

type InternalCandidate = {
  id: string;
  kind: 'layout' | 'slide';
  name: string;
  layoutType: string | null;
  slideIndex: number | null;
  totalSlides: number;
  textSummary: string;
  hasTable: boolean;
  boxCount: number;
  bgColor: string;
  bands: EdgeBands;
  boxes: TextBoxInfo[];
  hasEditableText: boolean;
  hasImage: boolean;
  hasFullCanvasRaster: boolean;
  assetBytes: Buffer | null;
  assetMime: DeckTemplateAssetMime | null;
  layoutPath: string | null;
};

function scoreForRole(c: InternalCandidate, role: DeckTemplateRole): number {
  let score = 0;
  const label = `${c.name} ${c.layoutType ?? ''}`;
  const isFirst = c.slideIndex === 1;
  const isLast = c.slideIndex !== null && c.totalSlides >= 2 && c.slideIndex === c.totalSlides;
  const dark = isDarkColor(c.bgColor);

  if (role === DeckTemplateRole.Cover) {
    if (c.layoutType === 'title') score += 80;
    if (COVER_RE.test(label)) score += 70;
    if (isFirst) score += 55;
    if (c.bands.topOccupied > 20) score += 10;
    if (c.hasTable) score -= 40;
    if (c.kind === 'slide' && isFirst) score += 15;
    if (ENDING_RE.test(label)) score -= 60;
    if (SECTION_RE.test(label)) score -= 40;
  } else if (role === DeckTemplateRole.Section) {
    if (c.layoutType === 'secHead') score += 85;
    if (SECTION_RE.test(label)) score += 75;
    if (dark && !isFirst && !isLast) score += 45;
    else if (dark) score += 20;
    if (c.boxCount >= 1 && c.boxCount <= 3 && !c.hasTable) score += 15;
    if (c.hasTable) score -= 50;
    if (COVER_RE.test(label)) score -= 50;
    if (ENDING_RE.test(label)) score -= 50;
  } else if (role === DeckTemplateRole.Content) {
    if (c.layoutType === 'obj' || c.layoutType === 'twoObj' || c.layoutType === 'titleOnly') score += 75;
    if (CONTENT_RE.test(label)) score += 70;
    if (c.hasTable || c.boxCount >= 3) score += 35;
    if (!dark) score += 20;
    if (c.bands.bottomOccupied > 20) score += 30;
    if (COVER_RE.test(label)) score -= 55;
    if (SECTION_RE.test(label)) score -= 55;
    if (ENDING_RE.test(label)) score -= 55;
  } else {
    if (ENDING_RE.test(label)) score += 90;
    if (ENDING_TEXT_RE.test(c.textSummary)) score += 85;
    if (isLast && c.boxCount <= 3 && !c.hasTable) score += 40;
    if (COVER_RE.test(label)) score -= 40;
    if (CONTENT_RE.test(label)) score -= 40;
  }
  if (c.hasImage) score += 12;
  return score;
}

function suggestedTemplateName(fileName: string): string {
  const base = fileName.replace(/\.(pptx|potx)$/i, '').trim();
  return (base.length > 0 ? base : '导入的 PPT 模板').slice(0, DECK_TEMPLATE_NAME_MAX_CHARS);
}

/**
 * Automatically parses a `.pptx` or `.potx` buffer into reusable template candidates, palette,
 * visual chrome layers, safe text zones, and 4-role assignments (cover, section, content, ending).
 */
export async function parsePptxTemplate(bytes: Buffer, fileName: string): Promise<ParsedTemplateDraft> {
  if (bytes.length === 0) {
    throw new AppError(ErrorCode.DeckTemplateInvalid, 'Template file is empty');
  }
  if (bytes.length > DECK_TEMPLATE_BYTES_MAX) {
    throw new AppError(ErrorCode.DeckTemplateTooLarge, 'Template file exceeds size limit', {
      limit: DECK_TEMPLATE_BYTES_MAX,
    });
  }

  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch {
    throw new AppError(ErrorCode.DeckTemplateInvalid, 'File is not a valid ZIP/PPTX archive');
  }

  // Guard against zip bombs before inflating entries.
  let totalUnzipped = 0;
  for (const entry of Object.values(zip.files)) {
    if (entry.dir) continue;
    const raw = (entry as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize ?? 0;
    totalUnzipped += raw;
    if (totalUnzipped > DECK_TEMPLATE_UNZIPPED_BYTES_MAX) {
      throw new AppError(ErrorCode.DeckTemplateTooLarge, 'Unzipped PPTX exceeds size limit', {
        limit: DECK_TEMPLATE_UNZIPPED_BYTES_MAX,
      });
    }
  }

  const readText = async (path: string): Promise<string | null> => {
    const file = zip.file(path);
    if (file === null) return null;
    return file.async('string');
  };

  const presXml = await readText('ppt/presentation.xml');
  if (presXml === null) {
    throw new AppError(ErrorCode.DeckTemplateInvalid, 'Missing ppt/presentation.xml — not a PowerPoint template');
  }
  const presRoot = parseXml(presXml);
  const sldSz = child(presRoot, 'sldSz');
  const slideW = Number(sldSz?.attrs.cx) || DEFAULT_EMU_W;
  const slideH = Number(sldSz?.attrs.cy) || DEFAULT_EMU_H;
  const warnings: string[] = [];
  const aspect = slideW / slideH;
  if (Math.abs(aspect - 16 / 9) > 0.15) {
    warnings.push('原模板不是 16:9 比例，已自动按比例适配至 16:9 画布并保持素材不拉伸。');
  }

  // Load media assets (images only), indexed case-insensitively for Windows-authored `.pptx` packages.
  const mediaByPath = new Map<string, MediaAsset>();
  for (const [path, file] of Object.entries(zip.files)) {
    if (file.dir || !/^ppt\/media\//i.test(path)) continue;
    const ext = posix.extname(path).toLowerCase();
    const mime = MEDIA_MIME[ext];
    if (mime === undefined) continue;
    const buf = await file.async('nodebuffer');
    const asset: MediaAsset = { path, mime, bytes: buf };
    mediaByPath.set(path, asset);
    mediaByPath.set(path.toLowerCase(), asset);
  }

  // Parse theme colours from the first available theme XML.
  const themeEntry = Object.keys(zip.files)
    .filter((p) => /^ppt\/theme\/theme\d+\.xml$/i.test(p))
    .sort()[0];
  const themeColors = parseThemeColors(themeEntry !== undefined ? await readText(themeEntry) : null);

  // Load slide masters.
  const masters = new Map<string, { root: XmlNode; rels: Map<string, string> }>();
  for (const path of Object.keys(zip.files).filter((p) => /^ppt\/slideMasters\/slideMaster\d+\.xml$/i.test(p))) {
    const xml = await readText(path);
    const root = xml !== null ? parseXml(xml) : null;
    if (root === null) continue;
    masters.set(path, { root, rels: parseRels(await readText(relsPathOf(path)), path) });
  }

  // Load slide layouts.
  const layouts = new Map<
    string,
    {
      path: string;
      name: string;
      type: string | null;
      root: XmlNode;
      rels: Map<string, string>;
      masterPath: string | null;
    }
  >();
  const layoutPaths = Object.keys(zip.files)
    .filter((p) => /^ppt\/slideLayouts\/slideLayout\d+\.xml$/i.test(p))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  for (const path of layoutPaths) {
    const xml = await readText(path);
    const root = xml !== null ? parseXml(xml) : null;
    if (root === null) continue;
    const rels = parseRels(await readText(relsPathOf(path)), path);
    const masterPath = [...rels.values()].find((v) => v.startsWith('ppt/slideMasters/')) ?? null;
    const cSld = child(root, 'cSld');
    const name = cSld?.attrs.name?.trim() || posix.basename(path, '.xml');
    layouts.set(path, { path, name, type: root.attrs.type ?? null, root, rels, masterPath });
  }

  // Load presentation slide order.
  const presRels = parseRels(await readText(relsPathOf('ppt/presentation.xml')), 'ppt/presentation.xml');
  const sldIdLst = child(presRoot, 'sldIdLst');
  const slidePaths = children(sldIdLst, 'sldId')
    .map((n) => presRels.get(n.attrs['r:id'] ?? n.attrs.id ?? ''))
    .filter((p): p is string => p !== undefined && zip.file(p) !== null);

  const allAccents: string[] = [];
  const candidates: InternalCandidate[] = [];

  // Map layoutPath -> representative sample slide text boxes so layouts without placeholders inherit real text styling.
  const layoutSampleHints = new Map<string, { boxes: TextBoxInfo[]; hasTable: boolean; textSummary: string }>();

  const slideChromeKey = (c: InternalCandidate): string => {
    const assetHash =
      c.assetBytes === null ? 'none' : createHash('sha256').update(c.assetBytes).digest('hex').slice(0, 16);
    const bandKey = `${Math.round(c.bands.topOccupied)},${Math.round(c.bands.bottomOccupied)},${Math.round(c.bands.leftOccupied)},${Math.round(c.bands.rightOccupied)}`;
    const boxKey = c.boxes
      .slice(0, 2)
      .map(
        (b) =>
          `${b.phType ?? 'tx'}:${Math.round(b.box.x / 10)},${Math.round(b.box.y / 10)},${Math.round(b.box.w / 10)}`,
      )
      .join('|');
    return `${c.layoutPath ?? 'none'}:${c.bgColor}:${assetHash}:${bandKey}:${boxKey}`;
  };

  // Reserve budget for slide layouts so decks with > 40 slides never starve unused layouts or the closing slide.
  const reservedForLayouts = Math.min(layouts.size, Math.floor(DECK_TEMPLATE_MAX_CANDIDATES / 2));
  const slideCandidateBudget = Math.max(2, DECK_TEMPLATE_MAX_CANDIDATES - reservedForLayouts);

  // Always inspect slide 1 and the last slide first, then fill with intermediate slides.
  const orderedSlideIndices: number[] = [];
  if (slidePaths.length > 0) orderedSlideIndices.push(0);
  if (slidePaths.length > 1) orderedSlideIndices.push(slidePaths.length - 1);
  for (let i = 1; i < slidePaths.length - 1; i++) orderedSlideIndices.push(i);

  // Pre-extract layout text placeholders so sample slides that omit `<a:xfrm>` inherit layout placeholder geometry.
  const layoutTextMeta = new Map<string, { boxes: TextBoxInfo[]; hasEditableText: boolean }>();
  for (const layout of layouts.values()) {
    const extracted = extractTextBoxes(layout.root, themeColors, slideW, slideH);
    allAccents.push(...extracted.accentCandidates);
    layoutTextMeta.set(layout.path, { boxes: extracted.boxes, hasEditableText: extracted.hasEditableText });
  }

  // 1. Inspect sample slides, deduplicating visually identical intermediate slides as we go.
  const seenIntermediateChrome = new Set<string>();
  const slideCandidates: InternalCandidate[] = [];
  for (const i of orderedSlideIndices) {
    const slidePath = slidePaths[i];
    if (slidePath === undefined) continue;
    const isEndpoint = i === 0 || i === slidePaths.length - 1;
    if (!isEndpoint && slideCandidates.length >= slideCandidateBudget) break;

    const xml = await readText(slidePath);
    const root = xml !== null ? parseXml(xml) : null;
    if (root === null) continue;
    const rels = parseRels(await readText(relsPathOf(slidePath)), slidePath);
    const layoutPath = [...rels.values()].find((v) => v.startsWith('ppt/slideLayouts/')) ?? null;
    const layout = layoutPath !== null ? layouts.get(layoutPath) : undefined;
    const master =
      layout?.masterPath !== null && layout?.masterPath !== undefined ? masters.get(layout.masterPath) : undefined;

    const {
      boxes: rawBoxes,
      accentCandidates,
      hasTable,
      hasEditableText: slideEditable,
    } = extractTextBoxes(root, themeColors, slideW, slideH);
    allAccents.push(...accentCandidates);
    const layoutMeta = layoutPath !== null ? layoutTextMeta.get(layoutPath) : undefined;
    const boxes = rawBoxes.length > 0 ? rawBoxes : (layoutMeta?.boxes ?? []);
    const hasEditableText = slideEditable || (layoutMeta?.hasEditableText ?? false);
    const headline =
      rawBoxes
        .find((b) => b.text.length > 0)
        ?.text.split('\n')[0]
        ?.slice(0, 28) ?? '';
    const textSummary = allText(root).slice(0, 200);

    if (layoutPath !== null && !layoutSampleHints.has(layoutPath)) {
      layoutSampleHints.set(layoutPath, { boxes, hasTable, textSummary });
    }

    const contentShapeIds = new Set(rawBoxes.map((b) => b.shapeId).filter((id) => id.length > 0));
    const skipMasterShapes = root.attrs.showMasterSp === '0' || layout?.root.attrs.showMasterSp === '0';
    const layerChain = [
      ...(master !== undefined
        ? [{ root: master.root, rels: master.rels, isSampleSlide: false, skipShapes: skipMasterShapes }]
        : []),
      ...(layout !== undefined ? [{ root: layout.root, rels: layout.rels, isSampleSlide: false }] : []),
      { root, rels, isSampleSlide: true, contentShapeIds },
    ];
    const chrome = extractChromeFromLayers(layerChain, mediaByPath, themeColors, slideW, slideH);
    const layoutSuffix = layout !== undefined ? `（${layout.name}）` : '';
    const titlePart = headline.length > 0 ? ` · ${headline}` : '';

    const candidate: InternalCandidate = {
      id: `slide-${i + 1}`,
      kind: 'slide',
      name: `第 ${i + 1} 页${titlePart}${layoutSuffix}`,
      layoutType: layout?.type ?? null,
      slideIndex: i + 1,
      totalSlides: slidePaths.length,
      textSummary,
      hasTable,
      boxCount: boxes.length,
      bgColor: chrome.bgColor,
      bands: chrome.bands,
      boxes,
      hasEditableText,
      hasImage: chrome.hasVisual && chrome.assetBytes !== null,
      hasFullCanvasRaster: chrome.hasFullCanvasRaster,
      assetBytes: chrome.assetBytes,
      assetMime: chrome.assetMime,
      layoutPath,
    };

    if (!isEndpoint) {
      const key = slideChromeKey(candidate);
      if (seenIntermediateChrome.has(key)) continue;
      seenIntermediateChrome.add(key);
    }
    slideCandidates.push(candidate);
  }
  // Restore natural page order for slide candidates.
  slideCandidates.sort((a, b) => (a.slideIndex ?? 0) - (b.slideIndex ?? 0));
  candidates.push(...slideCandidates);

  // 2. Inspect slide layouts (essential for .potx templates with 0 slides and layouts not used by sample slides).
  let layoutIdx = 0;
  for (const layout of layouts.values()) {
    if (candidates.length >= DECK_TEMPLATE_MAX_CANDIDATES) break;
    layoutIdx++;
    const master = layout.masterPath !== null ? masters.get(layout.masterPath) : undefined;
    const layoutMeta = layoutTextMeta.get(layout.path);
    const layoutBoxes = layoutMeta?.boxes ?? [];
    const hint = layoutSampleHints.get(layout.path);
    const boxes = layoutBoxes.length > 0 ? layoutBoxes : (hint?.boxes ?? []);
    const hasEditableText = (layoutMeta?.hasEditableText ?? false) || (hint?.boxes.length ?? 0) > 0;
    const skipMasterShapes = layout.root.attrs.showMasterSp === '0';
    const layerChain = [
      ...(master !== undefined
        ? [{ root: master.root, rels: master.rels, isSampleSlide: false, skipShapes: skipMasterShapes }]
        : []),
      { root: layout.root, rels: layout.rels, isSampleSlide: false },
    ];
    const chrome = extractChromeFromLayers(layerChain, mediaByPath, themeColors, slideW, slideH);
    candidates.push({
      id: `layout-${layoutIdx}`,
      kind: 'layout',
      name: `版式：${layout.name}`,
      layoutType: layout.type,
      slideIndex: null,
      totalSlides: slidePaths.length,
      textSummary: hint?.textSummary ?? layout.name,
      hasTable: hint?.hasTable ?? false,
      boxCount: boxes.length,
      bgColor: chrome.bgColor,
      bands: chrome.bands,
      boxes,
      hasEditableText,
      hasImage: chrome.hasVisual && chrome.assetBytes !== null,
      hasFullCanvasRaster: chrome.hasFullCanvasRaster,
      assetBytes: chrome.assetBytes,
      assetMime: chrome.assetMime,
      layoutPath: layout.path,
    });
  }

  if (candidates.length === 0) {
    throw new AppError(ErrorCode.DeckTemplateInvalid, 'No slide layouts or slides found in PPTX template');
  }

  const deduped = candidates;

  // Classify best candidate for each of the 4 template roles.
  const pickBest = (role: DeckTemplateRole, exclude: ReadonlySet<string>): InternalCandidate | null => {
    let best: InternalCandidate | null = null;
    let bestScore = -Infinity;
    for (const c of deduped) {
      let s = scoreForRole(c, role);
      if (exclude.has(c.id)) s -= 25;
      if (s > bestScore) {
        bestScore = s;
        best = c;
      }
    }
    if (role === DeckTemplateRole.Ending && bestScore < 45) return null;
    return best;
  };

  const used = new Set<string>();
  const coverPick = pickBest(DeckTemplateRole.Cover, used) ?? deduped[0];
  if (coverPick === undefined) throw new AppError(ErrorCode.DeckTemplateInvalid, 'No cover candidate found');
  used.add(coverPick.id);

  const contentPick = pickBest(DeckTemplateRole.Content, used) ?? deduped[0] ?? coverPick;
  used.add(contentPick.id);

  const sectionPick = pickBest(DeckTemplateRole.Section, used) ?? contentPick;
  used.add(sectionPick.id);

  const endingPick = pickBest(DeckTemplateRole.Ending, used);

  // Derive the overall deck palette from the content candidate's background + most frequent brand accent.
  const accentFreq = new Map<string, number>();
  for (const color of allAccents) accentFreq.set(color, (accentFreq.get(color) ?? 0) + 1);
  const topAccent = [...accentFreq.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  // Prefer neutral body text colour for content ink so a bright red accent title never dyes all bullets red.
  const bodyInk = contentPick.boxes.find(
    (b) => (b.phType === 'body' || b.phType === 'obj') && b.color !== null && colorSpread(b.color) < 75,
  )?.color;
  const anyNeutralInk = contentPick.boxes.find((b) => b.color !== null && colorSpread(b.color) < 75)?.color;
  const contentInk = bodyInk ?? anyNeutralInk ?? undefined;
  const palette = derivePalette(themeColors, {
    contentBg: contentPick.bgColor,
    ...(topAccent !== undefined ? { preferredAccent: topAccent } : {}),
    ...(contentInk !== undefined ? { preferredInk: contentInk } : {}),
  });

  const assignments: DeckTemplateAssignments = {
    [DeckTemplateRole.Cover]: coverPick.id,
    [DeckTemplateRole.Section]: sectionPick.id,
    [DeckTemplateRole.Content]: contentPick.id,
    [DeckTemplateRole.Ending]: endingPick?.id ?? null,
  };

  const roleByCandidateId = new Map<string, DeckTemplateRole>([
    [coverPick.id, DeckTemplateRole.Cover],
    [sectionPick.id, DeckTemplateRole.Section],
    [contentPick.id, DeckTemplateRole.Content],
  ]);
  if (endingPick !== null) roleByCandidateId.set(endingPick.id, DeckTemplateRole.Ending);

  const assets = new Map<string, ParsedCandidateAsset>();
  const dtoCandidates: DeckTemplateCandidateDTO[] = deduped.map((c) => {
    const detectedRole = roleByCandidateId.get(c.id) ?? null;
    const roleHint =
      detectedRole ??
      (COVER_RE.test(c.name)
        ? DeckTemplateRole.Cover
        : SECTION_RE.test(c.name)
          ? DeckTemplateRole.Section
          : ENDING_RE.test(c.name) || ENDING_TEXT_RE.test(c.textSummary)
            ? DeckTemplateRole.Ending
            : DeckTemplateRole.Content);

    if (c.assetBytes !== null && c.assetMime !== null) {
      assets.set(c.id, { bytes: c.assetBytes, mime: c.assetMime });
    }
    return {
      id: c.id,
      kind: c.kind,
      name: c.name,
      detectedRole,
      roleSpec: buildRoleSpec({
        roleHint,
        bgColor: c.bgColor,
        bands: c.bands,
        boxes: c.boxes,
        hasEditableText: c.hasEditableText,
        palette,
        hasImage: c.assetBytes !== null && c.assetMime !== null,
        hasFullCanvasRaster: c.hasFullCanvasRaster,
        imageMime: c.assetMime,
        sourceLabel: c.name,
      }),
    };
  });

  if (endingPick === null) {
    warnings.push('未在原文件中自动识别到专门的尾页（致谢/封底），已暂设为不启用，你也可以从候选页中手动指定。');
  }

  return {
    result: {
      suggestedName: suggestedTemplateName(fileName),
      sourceFileName: fileName,
      slideWidthPx: Math.round((slideW / 914400) * 96),
      slideHeightPx: Math.round((slideH / 914400) * 96),
      palette,
      candidates: dtoCandidates,
      assignments,
      warnings,
    },
    assets,
  };
}
