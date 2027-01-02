import { describe, expect, it } from 'vitest';
import {
  extractRecentTerminalOutput,
  readRecentTerminalBuffer,
  type TerminalCellLike,
  type TerminalLineLike,
} from './terminal-output.ts';

function makeLine(raw: string, cols: number, wrapped = false, trailingNull = false): TerminalLineLike {
  const cells: TerminalCellLike[] = Array.from({ length: cols }, (_, i) => {
    const ch = raw[i];
    if (ch !== undefined) {
      return { getCode: () => ch.charCodeAt(0), getWidth: () => 1, getChars: () => ch };
    }
    return { getCode: () => 0, getWidth: () => 1, getChars: () => '' };
  });
  if (trailingNull && cells.length > 0) {
    cells[cells.length - 1] = { getCode: () => 0, getWidth: () => 1, getChars: () => '' };
  }
  return {
    isWrapped: wrapped,
    length: cells.length,
    getCell: (x) => cells[x],
    translateToString(trimRight = false, startColumn = 0, endColumn = cells.length) {
      const slice = cells
        .slice(startColumn, endColumn)
        .map((c) => c.getChars())
        .join('');
      return trimRight ? slice.replace(/[ \t]+$/u, '') : slice;
    },
  };
}

describe('extractRecentTerminalOutput', () => {
  it('joins soft-wrapped lines and trims outer blank lines', () => {
    expect(
      extractRecentTerminalOutput([
        { text: '   ' },
        { text: 'error: long ' },
        { text: 'message here', wrapped: true },
        { text: 'exit code 1   ' },
        { text: '' },
      ]),
    ).toBe('error: long message here\nexit code 1');
  });

  it('keeps only the trailing maxLines lines', () => {
    const lines = Array.from({ length: 6 }, (_, i) => ({ text: `line ${i + 1}` }));
    expect(extractRecentTerminalOutput(lines, 3)).toBe('line 4\nline 5\nline 6');
  });

  it('returns empty string when buffer has only whitespace', () => {
    expect(extractRecentTerminalOutput([{ text: '' }, { text: '  ' }])).toBe('');
  });
});

describe('readRecentTerminalBuffer', () => {
  it('preserves written trailing spaces on soft-wrapped rows', () => {
    const lines = [makeLine('error: long ', 12, false), makeLine('message here', 12, true)];
    const buffer = { baseY: 0, cursorY: 1, getLine: (y: number) => lines[y] };
    expect(readRecentTerminalBuffer(buffer, 12)).toBe('error: long message here');
  });

  it('strips trailing unwritten null padding cells before joining wrapped rows', () => {
    const lines = [makeLine('hello world', 12, false, true), makeLine('next', 12, true)];
    const buffer = { baseY: 0, cursorY: 1, getLine: (y: number) => lines[y] };
    expect(readRecentTerminalBuffer(buffer, 12)).toBe('hello worldnext');
  });
});
