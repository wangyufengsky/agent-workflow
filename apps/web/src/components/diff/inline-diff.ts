import { diffWordsWithSpace } from 'diff';
import type { ThemedToken } from './highlight.ts';

/** Half-open character range `[start, end)` inside a single line of text. */
export type InlineRange = readonly [start: number, end: number];
export type InlineDiffRanges = { oldRanges: InlineRange[]; newRanges: InlineRange[] };

export type InlineTextSegment = {
  text: string;
  changed: boolean;
};

export type InlineTokenSegment = {
  token: ThemedToken;
  content: string;
  changed: boolean;
};

const MAX_INLINE_DIFF_LENGTH = 800;
const MAX_CHANGE_RATIO = 0.75;

function pushRange(ranges: InlineRange[], start: number, end: number): void {
  if (end <= start) return;
  const last = ranges.at(-1);
  if (last !== undefined && last[1] >= start) {
    ranges[ranges.length - 1] = [last[0], Math.max(last[1], end)];
    return;
  }
  ranges.push([start, end]);
}

/**
 * Computes word-level inline diff ranges for a paired deletion/addition line.
 * Falls back to empty ranges (whole-line highlight) when either line is very long
 * or when most of the pair was rewritten so inline marks would only add noise.
 */
export function computeInlineDiffRanges(oldText: string, newText: string): InlineDiffRanges {
  if (oldText === newText || oldText.length > MAX_INLINE_DIFF_LENGTH || newText.length > MAX_INLINE_DIFF_LENGTH) {
    return { oldRanges: [], newRanges: [] };
  }

  const totalLength = oldText.length + newText.length;
  if (totalLength === 0) return { oldRanges: [], newRanges: [] };

  const changes = diffWordsWithSpace(oldText, newText);
  const oldRanges: InlineRange[] = [];
  const newRanges: InlineRange[] = [];
  let oldPos = 0;
  let newPos = 0;
  let oldChanged = 0;
  let newChanged = 0;

  for (const change of changes) {
    const len = change.value.length;
    if (change.removed) {
      pushRange(oldRanges, oldPos, oldPos + len);
      oldPos += len;
      oldChanged += len;
    } else if (change.added) {
      pushRange(newRanges, newPos, newPos + len);
      newPos += len;
      newChanged += len;
    } else {
      oldPos += len;
      newPos += len;
    }
  }

  if ((oldChanged + newChanged) / totalLength > MAX_CHANGE_RATIO) {
    return { oldRanges: [], newRanges: [] };
  }

  return { oldRanges, newRanges };
}

function sliceByRanges(
  text: string,
  baseOffset: number,
  ranges: readonly InlineRange[],
  rangeIndex: number,
): { parts: InlineTextSegment[]; nextRangeIndex: number } {
  const parts: InlineTextSegment[] = [];
  const sliceEnd = baseOffset + text.length;
  let cursor = baseOffset;
  let ri = rangeIndex;

  while (ri < ranges.length) {
    const range = ranges[ri];
    if (range === undefined || range[0] >= sliceEnd) break;
    if (range[1] <= cursor) {
      ri++;
      continue;
    }
    if (range[0] > cursor) {
      parts.push({ text: text.slice(cursor - baseOffset, range[0] - baseOffset), changed: false });
    }
    const markStart = Math.max(range[0], cursor);
    const markEnd = Math.min(range[1], sliceEnd);
    if (markEnd > markStart) {
      parts.push({ text: text.slice(markStart - baseOffset, markEnd - baseOffset), changed: true });
    }
    cursor = markEnd;
    if (range[1] <= sliceEnd) ri++;
    else break;
  }

  if (cursor < sliceEnd) {
    parts.push({ text: text.slice(cursor - baseOffset), changed: false });
  }
  return { parts, nextRangeIndex: ri };
}

/** Splits plain line text into unchanged/changed segments using inline diff ranges. */
export function splitTextByRanges(text: string, ranges: readonly InlineRange[]): InlineTextSegment[] {
  if (text.length === 0) return [];
  if (ranges.length === 0) return [{ text, changed: false }];
  return sliceByRanges(text, 0, ranges, 0).parts;
}

/**
 * Splits a line's Shiki tokens along inline diff range boundaries while preserving
 * each token's original styling metadata. Token offsets are measured from index 0
 * of the line (not `token.offset`, which is document-relative).
 */
export function splitTokensByRanges(
  tokens: readonly ThemedToken[],
  ranges: readonly InlineRange[],
): InlineTokenSegment[] {
  if (tokens.length === 0) return [];
  if (ranges.length === 0) {
    return tokens
      .filter((t) => t.content.length > 0)
      .map((token) => ({ token, content: token.content, changed: false }));
  }

  const segments: InlineTokenSegment[] = [];
  let pos = 0;
  let rangeIndex = 0;

  for (const token of tokens) {
    const len = token.content.length;
    if (len === 0) continue;
    const { parts, nextRangeIndex } = sliceByRanges(token.content, pos, ranges, rangeIndex);
    for (const part of parts) {
      segments.push({ token, content: part.text, changed: part.changed });
    }
    pos += len;
    rangeIndex = nextRangeIndex;
  }

  return segments;
}
