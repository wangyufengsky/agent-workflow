export type TerminalBufferLine = { text: string; wrapped?: boolean };

export interface TerminalCellLike {
  getCode(): number;
  getWidth(): number;
  getChars(): string;
}

export interface TerminalLineLike {
  readonly isWrapped: boolean;
  readonly length: number;
  getCell(x: number): TerminalCellLike | undefined;
  translateToString(trimRight?: boolean, startColumn?: number, endColumn?: number): string;
}

export interface TerminalBufferLike {
  readonly baseY: number;
  readonly cursorY: number;
  getLine(y: number): TerminalLineLike | undefined;
}

/** Reads recent rows from an xterm-like buffer while preserving written trailing spaces on soft-wrapped rows. */
export function readRecentTerminalBuffer(buffer: TerminalBufferLike, cols: number, maxLines = 50): string {
  const end = buffer.baseY + buffer.cursorY;
  const lines: TerminalBufferLine[] = [];
  for (let i = 0; i <= end; i++) {
    const line = buffer.getLine(i);
    if (!line) continue;
    const nextWrapped = i < end && buffer.getLine(i + 1)?.isWrapped === true;
    if (!nextWrapped) {
      lines.push({ text: line.translateToString(true), wrapped: line.isWrapped });
      continue;
    }
    let endCol = Math.min(line.length, cols);
    while (endCol > 0) {
      const cell = line.getCell(endCol - 1);
      if (!cell || (cell.getCode() === 0 && cell.getWidth() !== 0 && cell.getChars() === '')) {
        endCol--;
        continue;
      }
      break;
    }
    lines.push({ text: line.translateToString(false, 0, endCol), wrapped: line.isWrapped });
  }
  return extractRecentTerminalOutput(lines, maxLines);
}

/** Joins soft-wrapped terminal rows, trims outer blank lines and trailing spaces, and keeps the trailing `maxLines` lines. */
export function extractRecentTerminalOutput(lines: readonly TerminalBufferLine[], maxLines = 50): string {
  const joined: string[] = [];
  for (const line of lines) {
    if (line.wrapped && joined.length > 0) {
      joined[joined.length - 1] = (joined[joined.length - 1] ?? '') + line.text;
    } else {
      joined.push(line.text);
    }
  }
  const trimmed = joined.map((line) => line.replace(/[ \t]+$/u, ''));
  let start = 0;
  while (start < trimmed.length && !trimmed[start]?.trim()) start++;
  let end = trimmed.length;
  while (end > start && !trimmed[end - 1]?.trim()) end--;
  return trimmed.slice(Math.max(start, end - maxLines), end).join('\n');
}
