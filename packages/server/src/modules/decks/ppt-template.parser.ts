import { crc32 } from 'node:zlib';
import {
  AppError,
  DECK_TEMPLATE_BYTES_MAX,
  DECK_TEMPLATE_CANVAS_HEIGHT,
  DECK_TEMPLATE_CANVAS_WIDTH,
  DECK_TEMPLATE_DECORATIONS_MAX,
  DECK_TEMPLATE_FONT_MAX_CHARS,
  DECK_TEMPLATE_IMAGE_BYTES_MAX,
  DECK_TEMPLATE_IMAGE_DATA_URL_MAX_CHARS,
  DECK_TEMPLATE_IMAGE_MAX_DIMENSION,
  DECK_TEMPLATE_IMAGE_MAX_PIXELS,
  DECK_TEMPLATE_IMAGES_BYTES_MAX,
  DECK_TEMPLATE_NAME_MAX_CHARS,
  DECK_TEMPLATE_UNZIPPED_BYTES_MAX,
  DECK_TEMPLATE_XML_BYTES_MAX,
  type DeckSlidePaletteDTO,
  type DeckTemplateDecorationDTO,
  DeckTemplateLayer,
  ErrorCode,
} from '@aw/shared';
import { type SaxesAttributeNS, SaxesParser, type SaxesTagNS } from 'saxes';
import { assertUnzipsWithin, readZipEntryWithinLimit, type ZipEntry, zipEntries } from '../office/index.ts';
import { buildSlidePalette, normalizeHex, type ThemeColorScheme } from './ppt-template.colors.ts';

const PRESENTATION_PART = 'ppt/presentation.xml';
const RELATIONSHIP_NS = new Set([
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  'http://purl.oclc.org/ooxml/officeDocument/relationships',
]);
const RELATIONSHIP_BASES = [
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  'http://purl.oclc.org/ooxml/officeDocument/relationships',
] as const;
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
const DEFAULT_TEMPLATE_NAME = '自定义模板';
const MIN_DECORATION_SPAN = 1;
const BACKGROUND_AREA_RATIO = 0.55;
const NEAR_FULL_RATIO = 0.98;

const invalid = (message: string, details?: Record<string, unknown>) =>
  new AppError(ErrorCode.DeckTemplateInvalid, message, details);
const tooLarge = (message: string, limit: number) => new AppError(ErrorCode.DeckTemplateTooLarge, message, { limit });
const imageTooLarge = () =>
  new AppError(ErrorCode.DeckTemplateTooLarge, 'Master image dimensions exceed the allowed limit', {
    limit: DECK_TEMPLATE_IMAGE_MAX_PIXELS,
    maxDimension: DECK_TEMPLATE_IMAGE_MAX_DIMENSION,
  });

function mapZipError(error: unknown): never {
  if (error instanceof AppError) {
    if (error.code === ErrorCode.AttachmentTooLarge) {
      throw tooLarge('The PPTX exceeds the unzipped size limit', DECK_TEMPLATE_UNZIPPED_BYTES_MAX);
    }
    if (error.code === ErrorCode.AttachmentParseFailed) throw invalid(error.message);
  }
  throw invalid('The file is not a valid PPTX package');
}

/** 80 UTF-16 units at most, without cutting a surrogate pair when the display name contains emoji. */
function truncateChars(value: string, max: number): string {
  let result = '';
  for (const char of value) {
    if (result.length + char.length > max) break;
    result += char;
  }
  return result;
}

/**
 * Takes the display name from the uploaded file name. The extension check happens before control characters
 * are removed, so a file such as `deck.pptx.exe` cannot pass as a presentation.
 */
export function templateNameFromFilename(filename: string): string {
  const base = filename.split(/[\\/]/).at(-1) ?? '';
  if (!base.toLowerCase().endsWith('.pptx')) {
    throw invalid('Only .pptx files can be imported as PPT templates');
  }
  const cleaned = base
    .slice(0, -5)
    .replace(/\p{Cc}/gu, '')
    .trim();
  const name = truncateChars(cleaned, DECK_TEMPLATE_NAME_MAX_CHARS).trim();
  return name === '' ? DEFAULT_TEMPLATE_NAME : name;
}

type Relationship = {
  id: string;
  type: string;
  target: string;
  external: boolean;
};

type Package = {
  bytes: Buffer;
  entries: Map<string, ZipEntry>;
};

function assertZip64Absent(bytes: Buffer): void {
  if (bytes.length < 22) throw invalid('The file is not a zip package');
  const lowest = Math.max(0, bytes.length - 22 - 0xffff);
  let end = -1;
  for (let at = bytes.length - 22; at >= lowest; at -= 1) {
    if (bytes.readUInt32LE(at) === 0x06054b50) {
      end = at;
      break;
    }
  }
  if (end < 0) throw invalid('The file is not a zip package');
  if (
    bytes.readUInt16LE(end + 4) === 0xffff ||
    bytes.readUInt16LE(end + 6) === 0xffff ||
    bytes.readUInt16LE(end + 8) === 0xffff ||
    bytes.readUInt16LE(end + 10) === 0xffff ||
    bytes.readUInt32LE(end + 12) === 0xffffffff ||
    bytes.readUInt32LE(end + 16) === 0xffffffff ||
    (end >= 20 && bytes.readUInt32LE(end - 20) === 0x07064b50)
  ) {
    throw invalid('ZIP64 packages are not supported');
  }
}

function validateEntryName(name: string): void {
  if (
    name.length === 0 ||
    name.includes('\\') ||
    name.includes('\0') ||
    /[\p{Cc}]/u.test(name) ||
    name.startsWith('/') ||
    /^[A-Za-z]:/.test(name)
  ) {
    throw invalid('The PPTX contains an unsafe part path');
  }
  const directory = name.endsWith('/');
  const parts = name.split('/');
  if (directory) parts.pop();
  if (parts.length === 0 || parts.some((part) => part.length === 0 || part === '.' || part === '..')) {
    throw invalid('The PPTX contains an unsafe part path');
  }
  for (const part of parts) {
    let decoded = part;
    try {
      decoded = decodeURIComponent(part);
    } catch {
      throw invalid('The PPTX contains a malformed part path');
    }
    if (
      decoded.length === 0 ||
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      decoded.includes('\0') ||
      /[\p{Cc}]/u.test(decoded)
    ) {
      throw invalid('The PPTX contains an unsafe part path');
    }
  }
}

function validateLocalHeader(bytes: Buffer, entry: ZipEntry): void {
  const at = entry.localOffset;
  if (at + 30 > bytes.length || bytes.readUInt32LE(at) !== 0x04034b50) {
    throw invalid(`Bad local header for ${entry.name}`);
  }
  const flags = bytes.readUInt16LE(at + 6);
  if ((flags & 0x0001) !== 0 || (flags & 0x0040) !== 0 || (flags & 0x2000) !== 0) {
    throw invalid('Encrypted PPTX packages are not supported');
  }
  if (bytes.readUInt16LE(at + 8) !== entry.method) {
    throw invalid(`Mismatched compression method for ${entry.name}`);
  }
  if ((flags & 0x0008) === 0 && entry.crc32 !== undefined && bytes.readUInt32LE(at + 14) !== entry.crc32) {
    throw invalid(`Mismatched CRC for ${entry.name}`);
  }
  if (entry.method !== 0 && entry.method !== 8) {
    throw invalid(`Unsupported compression method for ${entry.name}`);
  }
  const start = at + 30 + bytes.readUInt16LE(at + 26) + bytes.readUInt16LE(at + 28);
  if (start > bytes.length || entry.compressedSize > bytes.length - start) {
    throw invalid(`Truncated data for ${entry.name}`);
  }
}

function openPackage(bytes: Buffer): Package {
  if (bytes.length > DECK_TEMPLATE_BYTES_MAX) {
    throw tooLarge('The PPTX exceeds the upload size limit', DECK_TEMPLATE_BYTES_MAX);
  }
  assertZip64Absent(bytes);
  let list: ZipEntry[];
  try {
    list = zipEntries(bytes);
  } catch (error) {
    mapZipError(error);
  }
  const entries = new Map<string, ZipEntry>();
  for (const entry of list) {
    validateEntryName(entry.name);
    if (entries.has(entry.name)) throw invalid('The PPTX contains duplicate part names');
    validateLocalHeader(bytes, entry);
    entries.set(entry.name, entry);
  }
  return { bytes, entries };
}

function entryOf(pkg: Package, path: string): ZipEntry {
  const entry = pkg.entries.get(path);
  if (entry === undefined) throw invalid(`The PPTX is missing ${path}`);
  return entry;
}

function readEntry(pkg: Package, entry: ZipEntry, limit: number, label: string): Buffer {
  if (entry.size > limit) throw tooLarge(`${label} exceeds its size limit`, limit);
  let bytes: Buffer;
  try {
    bytes = readZipEntryWithinLimit(pkg.bytes, entry, limit);
  } catch (error) {
    if (error instanceof AppError && error.code === ErrorCode.AttachmentTooLarge) {
      throw tooLarge(`${label} exceeds its size limit`, limit);
    }
    mapZipError(error);
  }
  if (bytes.length > limit) throw tooLarge(`${label} exceeds its size limit`, limit);
  return bytes;
}

function partBytes(pkg: Package, path: string, limit: number, label: string): Buffer {
  return readEntry(pkg, entryOf(pkg, path), limit, label);
}

function decodeUtf8(bytes: Buffer, label: string): string {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (text.includes('\0')) throw new Error('NUL in XML');
    return text;
  } catch {
    throw invalid(`${label} is not valid UTF-8 XML`);
  }
}

function xmlPart(pkg: Package, path: string): string {
  return decodeUtf8(partBytes(pkg, path, DECK_TEMPLATE_XML_BYTES_MAX, `XML part ${path}`), path);
}

function plainAttribute(tag: SaxesTagNS, local: string): string | undefined {
  for (const value of Object.values(tag.attributes)) {
    if (value.local === local && value.prefix === '') return value.value;
  }
  return undefined;
}

function relationshipAttribute(tag: SaxesTagNS, local: string): string | undefined {
  for (const value of Object.values(tag.attributes) satisfies SaxesAttributeNS[]) {
    if (value.local === local && RELATIONSHIP_NS.has(value.uri)) return value.value;
  }
  return undefined;
}

function walkXml(
  xml: string,
  onOpen: (tag: SaxesTagNS, ancestors: readonly SaxesTagNS[]) => void,
  onClose?: (tag: SaxesTagNS, ancestors: readonly SaxesTagNS[]) => void,
): void {
  const parser = new SaxesParser<{ xmlns: true }>({ xmlns: true });
  const stack: SaxesTagNS[] = [];
  parser.on('doctype', () => {
    throw invalid('XML doctype declarations are not allowed in PPT templates');
  });
  parser.on('error', (error) => {
    throw error;
  });
  parser.on('opentag', (tag) => {
    onOpen(tag, stack);
    stack.push(tag);
  });
  parser.on('closetag', (tag) => {
    const closed = stack.pop();
    if (closed?.name !== tag.name) throw invalid('Malformed XML nesting');
    onClose?.(tag, stack);
  });
  try {
    parser.write(xml).close();
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw invalid('The PPTX contains malformed XML');
  }
}

function requireRoot(root: string | undefined, expected: string): void {
  if (root !== expected) throw invalid(`Expected ${expected} XML root in the PPTX`);
}

function parseRelationships(xml: string): Map<string, Relationship> {
  const relationships = new Map<string, Relationship>();
  let root: string | undefined;
  walkXml(xml, (tag, ancestors) => {
    if (ancestors.length === 0) {
      root = tag.local;
      return;
    }
    if (tag.local !== 'Relationship' || ancestors.at(-1)?.local !== 'Relationships') return;
    const id = plainAttribute(tag, 'Id');
    const type = plainAttribute(tag, 'Type');
    const target = plainAttribute(tag, 'Target');
    const mode = plainAttribute(tag, 'TargetMode');
    if (id === undefined || id === '' || type === undefined || target === undefined || target === '') {
      throw invalid('The PPTX contains an invalid relationship');
    }
    if (relationships.has(id)) throw invalid('The PPTX contains duplicate relationship ids');
    const normalizedMode = mode?.toLowerCase();
    if (normalizedMode !== undefined && normalizedMode !== 'internal' && normalizedMode !== 'external') {
      throw invalid('The PPTX contains an unsupported relationship mode');
    }
    relationships.set(id, { id, type, target, external: normalizedMode === 'external' });
  });
  requireRoot(root, 'Relationships');
  return relationships;
}

function relationshipsPath(part: string): string {
  const slash = part.lastIndexOf('/');
  const dir = slash < 0 ? '' : part.slice(0, slash + 1);
  const file = part.slice(slash + 1);
  return `${dir}_rels/${file}.rels`;
}

function relationshipsOf(pkg: Package, sourcePart: string): Map<string, Relationship> {
  const path = relationshipsPath(sourcePart);
  return parseRelationships(xmlPart(pkg, path));
}

function resolveTarget(basePart: string, target: string): string {
  if (
    target.includes('\\') ||
    target.includes('?') ||
    target.includes('#') ||
    target.includes('\0') ||
    /[\p{Cc}]/u.test(target) ||
    /^[A-Za-z][A-Za-z0-9+.-]*:/.test(target)
  ) {
    throw invalid('The PPTX contains an unsafe relationship target');
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(target);
  } catch {
    throw invalid('The PPTX contains a malformed relationship target');
  }
  if (
    decoded.includes('\\') ||
    decoded.includes('?') ||
    decoded.includes('#') ||
    decoded.includes('\0') ||
    decoded.includes(':') ||
    /[\p{Cc}]/u.test(decoded)
  ) {
    throw invalid('The PPTX contains an unsafe relationship target');
  }
  const absolute = decoded.startsWith('/');
  const raw = decoded.split('/');
  if (absolute && (raw[0] !== '' || raw[1] === '')) {
    throw invalid('The PPTX contains an unsafe relationship target');
  }
  const segments = absolute ? raw.slice(1) : [...basePart.split('/').slice(0, -1), ...raw];
  const stack: string[] = [];
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index] ?? '';
    if (segment === '' && !(absolute && index === 0)) {
      throw invalid('The PPTX contains a malformed relationship target');
    }
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (stack.length === 0) throw invalid('The PPTX relationship escapes its package');
      stack.pop();
      continue;
    }
    stack.push(segment);
  }
  if (stack.length === 0) throw invalid('The PPTX relationship has no target part');
  return stack.join('/');
}

function requiredRelationship(
  relationships: ReadonlyMap<string, Relationship>,
  id: string,
  endpoint: string,
): Relationship {
  const relationship = relationships.get(id);
  if (relationship === undefined) throw invalid(`The PPTX is missing relationship ${id}`);
  if (relationship.external) throw invalid('External PPTX relationships are not supported');
  if (!RELATIONSHIP_BASES.some((base) => relationship.type === `${base}/${endpoint}`)) {
    throw invalid(`Relationship ${id} is not a ${endpoint} relationship`);
  }
  return relationship;
}

function requirePart(pkg: Package, path: string): void {
  if (!pkg.entries.has(path)) throw invalid(`The PPTX is missing ${path}`);
}

function presentationRelationships(pkg: Package, sourcePart: string, id: string, endpoint: string): string {
  const target = resolveTarget(sourcePart, requiredRelationship(relationshipsOf(pkg, sourcePart), id, endpoint).target);
  requirePart(pkg, target);
  return target;
}

/** Slide → layout and layout → master have no XML id element; PowerPoint stores those links only in `.rels`. */
function singleRelationshipTarget(pkg: Package, sourcePart: string, endpoint: string): string {
  const matches = [...relationshipsOf(pkg, sourcePart).values()].filter((relationship) =>
    RELATIONSHIP_BASES.some((base) => relationship.type === `${base}/${endpoint}`),
  );
  if (matches.length > 1) throw invalid(`The PPTX ${sourcePart} has more than one ${endpoint} relationship`);
  const [relationship] = matches;
  if (relationship === undefined) throw invalid(`The PPTX ${sourcePart} has no ${endpoint} relationship`);
  if (relationship.external) throw invalid('External PPTX relationships are not supported');
  const target = resolveTarget(sourcePart, relationship.target);
  requirePart(pkg, target);
  return target;
}

type PresentationInfo = {
  width: number;
  height: number;
  slideIds: string[];
  masterIds: string[];
};

function parsePresentation(xml: string): PresentationInfo {
  let root: string | undefined;
  let width: number | undefined;
  let height: number | undefined;
  const slideIds: string[] = [];
  const masterIds: string[] = [];
  walkXml(xml, (tag, ancestors) => {
    if (ancestors.length === 0) {
      root = tag.local;
      return;
    }
    const parent = ancestors.at(-1)?.local;
    if (tag.local === 'sldSz') {
      const cx = plainAttribute(tag, 'cx');
      const cy = plainAttribute(tag, 'cy');
      if (cx === undefined || cy === undefined || !/^\d+$/.test(cx) || !/^\d+$/.test(cy)) {
        throw invalid('The PPTX slide size is invalid');
      }
      const parsedX = Number(cx);
      const parsedY = Number(cy);
      if (!Number.isSafeInteger(parsedX) || !Number.isSafeInteger(parsedY) || parsedX <= 0 || parsedY <= 0) {
        throw invalid('The PPTX slide size is invalid');
      }
      if (width !== undefined || height !== undefined) throw invalid('The PPTX has more than one slide size');
      width = parsedX;
      height = parsedY;
      return;
    }
    if (
      (tag.local === 'sldId' && parent === 'sldIdLst') ||
      (tag.local === 'sldMasterId' && parent === 'sldMasterIdLst')
    ) {
      const id = relationshipAttribute(tag, 'id');
      if (id === undefined || id === '') throw invalid(`The PPTX ${tag.local} has no relationship id`);
      (tag.local === 'sldId' ? slideIds : masterIds).push(id);
    }
  });
  requireRoot(root, 'presentation');
  if (width === undefined || height === undefined) throw invalid('The PPTX presentation has no slide size');
  const ratio = width / height;
  const target = 16 / 9;
  if (Math.abs(ratio - target) / target > 0.01) {
    throw invalid('Only 16:9 PPTX presentations can be imported');
  }
  return { width, height, slideIds, masterIds };
}

type ThemeParse = {
  palette: DeckSlidePaletteDTO;
  fontFamily: string | null;
};

const REQUIRED_THEME_COLORS = new Set(['dk1', 'lt1', 'accent1']);
const THEME_COLOR_SLOTS = new Set([
  'dk1',
  'lt1',
  'dk2',
  'lt2',
  'accent1',
  'accent2',
  'accent3',
  'accent4',
  'accent5',
  'accent6',
]);

function cleanFontFamily(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const font = value.replace(/\p{Cc}/gu, '').trim();
  if (font === '' || /^\+(?:mj|mn)-/.test(font)) return undefined;
  return truncateChars(font, DECK_TEMPLATE_FONT_MAX_CHARS).trim() || undefined;
}

/** Extracts the fixed palette, contrast-corrected colours and one reference font from a DrawingML theme. */
export function parseThemeXml(xml: string): ThemeParse {
  type FontGroup = 'major' | 'minor';
  const rawColors = new Map<string, string | undefined>();
  const fonts: Record<FontGroup, { ea?: string; latin?: string }> = { major: {}, minor: {} };
  let root: string | undefined;
  let slot: { name: string; depth: number; sawColor: boolean } | undefined;
  let fontGroup: { name: FontGroup; depth: number } | undefined;

  walkXml(
    xml,
    (tag, ancestors) => {
      if (ancestors.length === 0) {
        root = tag.local;
        return;
      }
      const parent = ancestors.at(-1)?.local;
      if (parent === 'clrScheme' && THEME_COLOR_SLOTS.has(tag.local)) {
        slot = { name: tag.local, depth: ancestors.length, sawColor: false };
        return;
      }
      if (slot !== undefined && (tag.local === 'srgbClr' || tag.local === 'sysClr')) {
        slot.sawColor = true;
        const value = tag.local === 'srgbClr' ? plainAttribute(tag, 'val') : plainAttribute(tag, 'lastClr');
        rawColors.set(slot.name, value === undefined ? undefined : normalizeHex(value));
        return;
      }
      if (parent === 'fontScheme' && (tag.local === 'majorFont' || tag.local === 'minorFont')) {
        fontGroup = { name: tag.local === 'majorFont' ? 'major' : 'minor', depth: ancestors.length };
        return;
      }
      if (fontGroup !== undefined && (tag.local === 'ea' || tag.local === 'latin')) {
        const preferred = cleanFontFamily(plainAttribute(tag, 'typeface'));
        if (preferred !== undefined) {
          if (tag.local === 'ea') fonts[fontGroup.name].ea ??= preferred;
          else fonts[fontGroup.name].latin ??= preferred;
        }
      }
    },
    (tag, ancestors) => {
      if (slot !== undefined && tag.local === slot.name && ancestors.length === slot.depth) {
        if (REQUIRED_THEME_COLORS.has(slot.name) && rawColors.get(slot.name) === undefined) {
          throw invalid(`The PPTX theme colour ${slot.name} is missing or unsupported`);
        }
        slot = undefined;
      }
      if (fontGroup !== undefined && ancestors.length === fontGroup.depth) {
        if (tag.local === (fontGroup.name === 'major' ? 'majorFont' : 'minorFont')) {
          fontGroup = undefined;
        }
      }
    },
  );
  requireRoot(root, 'theme');
  const dk1 = rawColors.get('dk1');
  const lt1 = rawColors.get('lt1');
  const accent1 = rawColors.get('accent1');
  if (dk1 === undefined || lt1 === undefined || accent1 === undefined) {
    throw invalid('The PPTX theme must define dk1, lt1 and accent1 colours');
  }
  const scheme: ThemeColorScheme = {
    dk1,
    lt1,
    dk2: rawColors.get('dk2') ?? null,
    lt2: rawColors.get('lt2') ?? null,
    accent1,
    accent2: rawColors.get('accent2') ?? null,
    accent3: rawColors.get('accent3') ?? null,
    accent4: rawColors.get('accent4') ?? null,
    accent5: rawColors.get('accent5') ?? null,
    accent6: rawColors.get('accent6') ?? null,
  };
  const fontFamily = fonts.minor.ea ?? fonts.minor.latin ?? fonts.major.ea ?? fonts.major.latin ?? null;
  return { palette: buildSlidePalette(scheme), fontFamily };
}

function isPng(bytes: Buffer): boolean {
  if (bytes.length < 8 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return false;
  let at = 8;
  let first = true;
  let sawData = false;
  while (at + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(at);
    if (length > bytes.length - at - 12) return false;
    const type = bytes.toString('ascii', at + 4, at + 8);
    const crcAt = at + 8 + length;
    if (crc32(bytes.subarray(at + 4, crcAt)) >>> 0 !== bytes.readUInt32BE(crcAt)) return false;
    if (first) {
      if (type !== 'IHDR' || length !== 13) return false;
      const width = bytes.readUInt32BE(at + 8);
      const height = bytes.readUInt32BE(at + 12);
      if (width === 0 || height === 0) return false;
      if (
        width > DECK_TEMPLATE_IMAGE_MAX_DIMENSION ||
        height > DECK_TEMPLATE_IMAGE_MAX_DIMENSION ||
        width * height > DECK_TEMPLATE_IMAGE_MAX_PIXELS
      ) {
        throw imageTooLarge();
      }
      first = false;
    }
    if (type === 'IDAT') sawData = true;
    at = crcAt + 4;
    if (type === 'IEND') return length === 0 && sawData && at === bytes.length;
  }
  return false;
}

function isJpeg(bytes: Buffer): boolean {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
  let at = 2;
  let sawFrame = false;
  let sawScan = false;
  const STANDALONE = new Set([0x01, 0xd8, 0xd9, 0xd0, 0xd1, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7]);
  const SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
  while (at < bytes.length) {
    while (at < bytes.length && bytes[at] === 0xff) at += 1;
    if (at >= bytes.length) return false;
    const marker = bytes[at] ?? 0;
    at += 1;
    if (marker === 0x00) return false;
    if (marker === 0xd9) return sawFrame && sawScan;
    if (STANDALONE.has(marker)) continue;
    if (at + 2 > bytes.length) return false;
    const length = bytes.readUInt16BE(at);
    if (length < 2 || at + length > bytes.length) return false;
    if (SOF.has(marker)) {
      if (length < 7) return false;
      const height = bytes.readUInt16BE(at + 3);
      const width = bytes.readUInt16BE(at + 5);
      if (width === 0 || height === 0) return false;
      if (
        width > DECK_TEMPLATE_IMAGE_MAX_DIMENSION ||
        height > DECK_TEMPLATE_IMAGE_MAX_DIMENSION ||
        width * height > DECK_TEMPLATE_IMAGE_MAX_PIXELS
      ) {
        throw imageTooLarge();
      }
      sawFrame = true;
    }
    if (marker === 0xda) {
      if (!sawFrame) return false;
      sawScan = true;
      at += length;
      while (at < bytes.length) {
        if (bytes[at] !== 0xff) {
          at += 1;
          continue;
        }
        let next = at + 1;
        while (next < bytes.length && bytes[next] === 0xff) next += 1;
        if (next >= bytes.length) return false;
        const escaped = bytes[next] ?? 0;
        if (escaped === 0x00 || (escaped >= 0xd0 && escaped <= 0xd7)) {
          at = next + 1;
          continue;
        }
        at = next - 1;
        break;
      }
      continue;
    }
    at += length;
  }
  return false;
}

function rasterKind(bytes: Buffer): 'png' | 'jpeg' | undefined {
  if (isPng(bytes)) return 'png';
  if (isJpeg(bytes)) return 'jpeg';
  return undefined;
}

type RawDecoration = {
  embed: string;
  layer: DeckTemplateLayer;
  box: { x: number; y: number; w: number; h: number } | null;
};

function parseIntegerAttribute(tag: SaxesTagNS, name: string): number | undefined {
  const raw = plainAttribute(tag, name);
  if (raw === undefined || !/^-?\d+$/.test(raw)) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : undefined;
}

function scanMasterDecorations(xml: string): RawDecoration[] {
  type Picture = {
    embed?: string;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
  };
  const decorations: RawDecoration[] = [];
  let root: string | undefined;
  let picture: Picture | undefined;
  let sawBackground = false;

  walkXml(
    xml,
    (tag, ancestors) => {
      if (ancestors.length === 0) {
        root = tag.local;
        return;
      }
      const parent = ancestors.at(-1);
      if (
        picture === undefined &&
        tag.local === 'pic' &&
        parent?.local === 'spTree' &&
        !ancestors.some((ancestor) => ancestor.local === 'grpSp')
      ) {
        picture = {};
      }
      if (tag.local === 'blip') {
        const embed = relationshipAttribute(tag, 'embed');
        const last = ancestors.slice(-3).map((ancestor) => ancestor.local);
        if (
          !sawBackground &&
          embed !== undefined &&
          last.length === 3 &&
          last[0] === 'bg' &&
          last[1] === 'bgPr' &&
          last[2] === 'blipFill'
        ) {
          sawBackground = true;
          decorations.push({
            embed,
            layer: DeckTemplateLayer.Background,
            box: {
              x: 0,
              y: 0,
              w: DECK_TEMPLATE_CANVAS_WIDTH,
              h: DECK_TEMPLATE_CANVAS_HEIGHT,
            },
          });
        } else if (picture !== undefined && picture.embed === undefined && embed !== undefined) {
          picture.embed = embed;
        }
      }
      if (picture !== undefined) {
        const underTransform = ancestors.some((ancestor) => ancestor.local === 'xfrm');
        if (tag.local === 'off' && underTransform) {
          const x = parseIntegerAttribute(tag, 'x');
          const y = parseIntegerAttribute(tag, 'y');
          if (x !== undefined && picture.x === undefined) picture.x = x;
          if (y !== undefined && picture.y === undefined) picture.y = y;
        }
        if (tag.local === 'ext' && underTransform && parent?.local === 'xfrm') {
          const width = parseIntegerAttribute(tag, 'cx');
          const height = parseIntegerAttribute(tag, 'cy');
          if (width !== undefined && picture.width === undefined) picture.width = width;
          if (height !== undefined && picture.height === undefined) picture.height = height;
        }
      }
    },
    (tag, ancestors) => {
      if (picture !== undefined && tag.local === 'pic' && ancestors.length > 0) {
        if (picture.embed !== undefined) {
          const box =
            picture.x !== undefined &&
            picture.y !== undefined &&
            picture.width !== undefined &&
            picture.height !== undefined
              ? { x: picture.x, y: picture.y, w: picture.width, h: picture.height }
              : null;
          decorations.push({ embed: picture.embed, layer: DeckTemplateLayer.Foreground, box });
        }
        picture = undefined;
      }
    },
  );
  requireRoot(root, 'sldMaster');
  return decorations;
}

const roundCoordinate = (value: number): number => Math.round(value * 100) / 100 + 0;
const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

function placedBox(
  raw: { x: number; y: number; w: number; h: number },
  slideWidth: number,
  slideHeight: number,
): { x: number; y: number; w: number; h: number; layer: DeckTemplateLayer } | undefined {
  if (raw.w <= 0 || raw.h <= 0) return undefined;
  const left = clamp((raw.x / slideWidth) * DECK_TEMPLATE_CANVAS_WIDTH, 0, DECK_TEMPLATE_CANVAS_WIDTH);
  const top = clamp((raw.y / slideHeight) * DECK_TEMPLATE_CANVAS_HEIGHT, 0, DECK_TEMPLATE_CANVAS_HEIGHT);
  const right = clamp(
    (raw.x / slideWidth) * DECK_TEMPLATE_CANVAS_WIDTH + (raw.w / slideWidth) * DECK_TEMPLATE_CANVAS_WIDTH,
    0,
    DECK_TEMPLATE_CANVAS_WIDTH,
  );
  const bottom = clamp(
    (raw.y / slideHeight) * DECK_TEMPLATE_CANVAS_HEIGHT + (raw.h / slideHeight) * DECK_TEMPLATE_CANVAS_HEIGHT,
    0,
    DECK_TEMPLATE_CANVAS_HEIGHT,
  );
  const x = roundCoordinate(left);
  const y = roundCoordinate(top);
  const w = roundCoordinate(right - left);
  const h = roundCoordinate(bottom - top);
  if (w < MIN_DECORATION_SPAN || h < MIN_DECORATION_SPAN) return undefined;
  const ratio = (w * h) / (DECK_TEMPLATE_CANVAS_WIDTH * DECK_TEMPLATE_CANVAS_HEIGHT);
  const nearFull =
    x <= DECK_TEMPLATE_CANVAS_WIDTH * (1 - NEAR_FULL_RATIO) * 0.5 &&
    y <= DECK_TEMPLATE_CANVAS_HEIGHT * (1 - NEAR_FULL_RATIO) * 0.5 &&
    w >= DECK_TEMPLATE_CANVAS_WIDTH * NEAR_FULL_RATIO &&
    h >= DECK_TEMPLATE_CANVAS_HEIGHT * NEAR_FULL_RATIO;
  return {
    x: Math.min(x, DECK_TEMPLATE_CANVAS_WIDTH),
    y: Math.min(y, DECK_TEMPLATE_CANVAS_HEIGHT),
    w,
    h,
    layer: ratio >= BACKGROUND_AREA_RATIO || nearFull ? DeckTemplateLayer.Background : DeckTemplateLayer.Foreground,
  };
}

type LoadedImage = { bytes: Buffer; mime: 'image/png' | 'image/jpeg' };

async function extractDecorations(
  pkg: Package,
  masterPart: string,
  masterXml: string,
  relationships: ReadonlyMap<string, Relationship>,
  presentation: PresentationInfo,
): Promise<DeckTemplateDecorationDTO[]> {
  const raw = scanMasterDecorations(masterXml);
  const seenCandidates = new Set<string>();
  const cache = new Map<string, LoadedImage>();
  const seenDecorations = new Set<string>();
  const decorations: DeckTemplateDecorationDTO[] = [];
  let imageBytesTotal = 0;

  for (const candidate of raw) {
    const candidateKey = `${candidate.embed}|${candidate.layer}|${JSON.stringify(candidate.box)}`;
    if (seenCandidates.has(candidateKey)) continue;
    seenCandidates.add(candidateKey);

    const relationship = requiredRelationship(relationships, candidate.embed, 'image');
    const mediaPart = resolveTarget(masterPart, relationship.target);
    const entry = entryOf(pkg, mediaPart);
    let loaded = cache.get(mediaPart);
    if (loaded === undefined) {
      const bytes = readEntry(pkg, entry, DECK_TEMPLATE_IMAGE_BYTES_MAX, `Image ${mediaPart}`);
      const kind = rasterKind(bytes);
      if (kind === undefined) {
        throw invalid(`Master media ${mediaPart} is not a valid PNG or JPEG image`);
      }
      loaded = { bytes, mime: kind === 'png' ? 'image/png' : 'image/jpeg' };
      cache.set(mediaPart, loaded);
    }

    const box =
      candidate.layer === DeckTemplateLayer.Background && candidate.box?.x === 0 && candidate.box.y === 0
        ? {
            x: 0,
            y: 0,
            w: DECK_TEMPLATE_CANVAS_WIDTH,
            h: DECK_TEMPLATE_CANVAS_HEIGHT,
            layer: DeckTemplateLayer.Background,
          }
        : candidate.box === null
          ? undefined
          : placedBox(candidate.box, presentation.width, presentation.height);
    if (box === undefined) continue;

    const dataUrl = `data:${loaded.mime};base64,${loaded.bytes.toString('base64')}`;
    if (dataUrl.length > DECK_TEMPLATE_IMAGE_DATA_URL_MAX_CHARS) {
      throw tooLarge('A template decoration exceeds the data URL size limit', DECK_TEMPLATE_IMAGE_BYTES_MAX);
    }
    const decoration: DeckTemplateDecorationDTO = {
      dataUrl,
      x: box.x,
      y: box.y,
      w: box.w,
      h: box.h,
      layer: candidate.layer === DeckTemplateLayer.Background ? DeckTemplateLayer.Background : box.layer,
    };
    const key = `${decoration.dataUrl}|${decoration.x}|${decoration.y}|${decoration.w}|${decoration.h}|${decoration.layer}`;
    if (seenDecorations.has(key)) continue;
    if (decorations.length >= DECK_TEMPLATE_DECORATIONS_MAX) {
      throw tooLarge(
        `A template can include at most ${DECK_TEMPLATE_DECORATIONS_MAX} master decorations`,
        DECK_TEMPLATE_DECORATIONS_MAX,
      );
    }
    if (imageBytesTotal + loaded.bytes.length > DECK_TEMPLATE_IMAGES_BYTES_MAX) {
      throw tooLarge('Master decorations exceed the total image size limit', DECK_TEMPLATE_IMAGES_BYTES_MAX);
    }
    seenDecorations.add(key);
    imageBytesTotal += loaded.bytes.length;
    decorations.push(decoration);
  }
  return decorations;
}

export type ParsedPptxTemplate = ThemeParse & {
  name: string;
  decorations: DeckTemplateDecorationDTO[];
};

/**
 * Parses a `.pptx` in memory and extracts only the selected master's theme and raster decorations. No uploaded
 * bytes or package parts are written to disk.
 */
export async function parsePptxTemplate(filename: string, bytes: Buffer): Promise<ParsedPptxTemplate> {
  const name = templateNameFromFilename(filename);
  const pkg = openPackage(bytes);
  try {
    await assertUnzipsWithin(bytes, [...pkg.entries.values()], DECK_TEMPLATE_UNZIPPED_BYTES_MAX);
  } catch (error) {
    mapZipError(error);
  }

  const presentationXml = xmlPart(pkg, PRESENTATION_PART);
  const presentation = parsePresentation(presentationXml);
  let masterPart: string;

  const firstSlideId = presentation.slideIds[0];
  if (firstSlideId !== undefined) {
    const slidePart = presentationRelationships(pkg, PRESENTATION_PART, firstSlideId, 'slide');
    const layoutPart = singleRelationshipTarget(pkg, slidePart, 'slideLayout');
    masterPart = singleRelationshipTarget(pkg, layoutPart, 'slideMaster');
  } else {
    const firstMasterId = presentation.masterIds[0];
    if (firstMasterId === undefined) throw invalid('The PPTX has no slide master');
    masterPart = presentationRelationships(pkg, PRESENTATION_PART, firstMasterId, 'slideMaster');
  }

  const masterRelationships = relationshipsOf(pkg, masterPart);
  const themeRelationships = [...masterRelationships.values()].filter((relationship) =>
    RELATIONSHIP_BASES.some((base) => relationship.type === `${base}/theme`),
  );
  if (themeRelationships.length > 1) throw invalid('The selected slide master has more than one theme relationship');
  const [themeRelationship] = themeRelationships;
  if (themeRelationship === undefined) throw invalid('The selected slide master has no theme relationship');
  if (themeRelationship.external) throw invalid('External PPTX theme relationships are not supported');
  const themePart = resolveTarget(masterPart, themeRelationship.target);
  requirePart(pkg, themePart);
  const theme = parseThemeXml(xmlPart(pkg, themePart));
  const masterXml = xmlPart(pkg, masterPart);
  const decorations = await extractDecorations(pkg, masterPart, masterXml, masterRelationships, presentation);
  return { name, ...theme, decorations };
}
