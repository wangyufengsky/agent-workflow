import { highlight } from '../../components/diff/highlight.ts';

export type HighlightToken = {
  content: string;
  color?: string | undefined;
};

export type HighlightLine = readonly HighlightToken[];

export const MAX_HIGHLIGHT_LINES = 3000;
export const MAX_HIGHLIGHT_BYTES = 200 * 1024;
const MAX_CACHE_ENTRIES = 24;

const MARKDOWN_EXTENSIONS = new Set(['md', 'mdx', 'markdown']);

const SYNTAX = {
  keyword: 'var(--syntax-token-keyword)',
  string: 'var(--syntax-token-string)',
  comment: 'var(--syntax-token-comment)',
  constant: 'var(--syntax-token-constant)',
  fn: 'var(--syntax-token-function)',
  punctuation: 'var(--syntax-token-punctuation)',
  link: 'var(--syntax-token-link)',
} as const;

const FENCE_RE = /^(\s{0,3})(`{3,}|~{3,})(.*)$/;
const HEADING_RE = /^(\s{0,3}#{1,6})(\s+.*)?$/;
const BLOCKQUOTE_RE = /^(\s{0,3}(?:>\s?)+)(.*)$/;
const HR_RE = /^\s{0,3}(?:([-*_])(?:\s*\1){2,})\s*$/;
const LIST_RE = /^(\s*)([-*+]|\d+[.)])(\s+)(\[[ xX]\]\s+)?(.*)$/;

const encoder = new TextEncoder();
const cache = new Map<string, HighlightLine[] | null>();

/** Whether a path points to a Markdown document (case-insensitive). */
export function isMarkdownFile(path: string): boolean {
  const name = path.split(/[\\/]/).at(-1) ?? path;
  const dot = name.lastIndexOf('.');
  if (dot < 0) return false;
  return MARKDOWN_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
}

/** Skip syntax highlighting for oversized files to keep scrolling and selection responsive. */
export function shouldSkipHighlight(content: string): boolean {
  if (content.length > MAX_HIGHLIGHT_BYTES) return true;
  let lines = 1;
  for (let i = 0; i < content.length; i++) {
    if (content.charCodeAt(i) === 10) {
      lines++;
      if (lines > MAX_HIGHLIGHT_LINES) return true;
    }
  }
  if (content.length * 3 > MAX_HIGHLIGHT_BYTES) {
    return encoder.encode(content).byteLength > MAX_HIGHLIGHT_BYTES;
  }
  return false;
}

function pushToken(tokens: HighlightToken[], content: string, color?: string) {
  if (content.length === 0) return;
  const prev = tokens.at(-1);
  if (prev && prev.color === color) {
    prev.content += content;
    return;
  }
  tokens.push(color === undefined ? { content } : { content, color });
}

function tokenizeInline(text: string, baseColor?: string): HighlightToken[] {
  const tokens: HighlightToken[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];

    if (ch === '`') {
      let tickEnd = i;
      while (text[tickEnd] === '`') tickEnd++;
      const marker = text.slice(i, tickEnd);
      const close = text.indexOf(marker, tickEnd);
      if (close >= 0) {
        pushToken(tokens, text.slice(i, close + marker.length), SYNTAX.string);
        i = close + marker.length;
        continue;
      }
      pushToken(tokens, marker, baseColor);
      i = tickEnd;
      continue;
    }

    if (ch === '[') {
      const labelEnd = text.indexOf('](', i + 1);
      if (labelEnd > i + 1) {
        const urlEnd = text.indexOf(')', labelEnd + 2);
        if (urlEnd > labelEnd + 2) {
          pushToken(tokens, '[', SYNTAX.punctuation);
          pushToken(tokens, text.slice(i + 1, labelEnd), SYNTAX.fn);
          pushToken(tokens, '](', SYNTAX.punctuation);
          pushToken(tokens, text.slice(labelEnd + 2, urlEnd), SYNTAX.link);
          pushToken(tokens, ')', SYNTAX.punctuation);
          i = urlEnd + 1;
          continue;
        }
      }
    }

    if ((ch === '*' && text[i + 1] === '*') || (ch === '_' && text[i + 1] === '_')) {
      const marker = text.slice(i, i + 2);
      const close = text.indexOf(marker, i + 2);
      if (close > i + 2) {
        pushToken(tokens, marker, SYNTAX.punctuation);
        pushToken(tokens, text.slice(i + 2, close), SYNTAX.constant);
        pushToken(tokens, marker, SYNTAX.punctuation);
        i = close + 2;
        continue;
      }
      pushToken(tokens, marker, baseColor);
      i += 2;
      continue;
    }

    pushToken(tokens, ch ?? '', baseColor);
    i++;
  }
  return tokens;
}

/**
 * Lightweight line-by-line Markdown source highlighter using colour-only CSS variable tokens.
 * Keeping font weight and style unchanged preserves exact glyph metrics in the textarea overlay.
 */
export function highlightMarkdownLines(content: string): HighlightLine[] {
  const lines = content.split(/\r?\n/);
  const result: HighlightLine[] = [];
  let fence: { char: '`' | '~'; length: number } | null = null;

  for (const line of lines) {
    const fenceMatch = FENCE_RE.exec(line);
    if (fenceMatch) {
      const indent = fenceMatch[1] ?? '';
      const marker = fenceMatch[2] ?? '';
      const info = fenceMatch[3] ?? '';
      const char = marker[0] === '~' ? '~' : '`';
      if (fence === null) {
        fence = { char, length: marker.length };
        const tokens: HighlightToken[] = [];
        pushToken(tokens, indent);
        pushToken(tokens, marker, SYNTAX.punctuation);
        pushToken(tokens, info, SYNTAX.constant);
        result.push(tokens);
        continue;
      }
      if (fence.char === char && marker.length >= fence.length && info.trim() === '') {
        fence = null;
        const tokens: HighlightToken[] = [];
        pushToken(tokens, indent);
        pushToken(tokens, marker + info, SYNTAX.punctuation);
        result.push(tokens);
        continue;
      }
    }

    if (fence !== null) {
      result.push(line.length === 0 ? [] : [{ content: line, color: SYNTAX.fn }]);
      continue;
    }

    if (HR_RE.test(line)) {
      result.push([{ content: line, color: SYNTAX.punctuation }]);
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      const tokens: HighlightToken[] = [];
      pushToken(tokens, heading[1] ?? '', SYNTAX.punctuation);
      if (heading[2] !== undefined) tokens.push(...tokenizeInline(heading[2], SYNTAX.keyword));
      result.push(tokens);
      continue;
    }

    const quote = BLOCKQUOTE_RE.exec(line);
    if (quote) {
      const tokens: HighlightToken[] = [];
      pushToken(tokens, quote[1] ?? '', SYNTAX.punctuation);
      tokens.push(...tokenizeInline(quote[2] ?? '', SYNTAX.comment));
      result.push(tokens);
      continue;
    }

    const list = LIST_RE.exec(line);
    if (list) {
      const tokens: HighlightToken[] = [];
      pushToken(tokens, list[1] ?? '');
      pushToken(tokens, list[2] ?? '', SYNTAX.keyword);
      pushToken(tokens, list[3] ?? '');
      if (list[4] !== undefined) pushToken(tokens, list[4], SYNTAX.constant);
      tokens.push(...tokenizeInline(list[5] ?? ''));
      result.push(tokens);
      continue;
    }

    result.push(tokenizeInline(line));
  }

  return result;
}

/** FNV-1a digest for compact bounded highlight cache keys. */
function digest(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return `${text.length}:${(hash >>> 0).toString(16)}`;
}

function cacheKey(path: string, content: string): string {
  return `${path}\0${digest(content)}`;
}

function remember(key: string, value: HighlightLine[] | null) {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  if (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

/** Returns cached highlight tokens for a file, or `undefined` if not yet computed. */
export function getCachedWorkspaceHighlight(path: string, content: string): HighlightLine[] | null | undefined {
  if (shouldSkipHighlight(content)) return null;
  if (isMarkdownFile(path)) return highlightMarkdownLines(content);
  return cache.get(cacheKey(path, content));
}

/** Highlights a workspace file via Markdown source colouring or Shiki, skipping oversized files. */
export async function highlightWorkspaceFile(path: string, content: string): Promise<HighlightLine[] | null> {
  if (shouldSkipHighlight(content)) return null;
  if (isMarkdownFile(path)) return highlightMarkdownLines(content);
  const key = cacheKey(path, content);
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  const tokens = await highlight(path, content);
  remember(key, tokens);
  return tokens;
}
