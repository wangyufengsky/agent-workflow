export type TerminalBufferLine = { text: string; wrapped?: boolean };

/** Joins soft-wrapped terminal rows, trims outer blank lines, and keeps the trailing `maxLines` lines. */
export function extractRecentTerminalOutput(lines: readonly TerminalBufferLine[], maxLines = 50): string {
  const joined: string[] = [];
  for (const line of lines) {
    if (line.wrapped && joined.length > 0) {
      joined[joined.length - 1] = (joined[joined.length - 1] ?? '') + line.text;
    } else {
      joined.push(line.text);
    }
  }
  let start = 0;
  while (start < joined.length && !joined[start]?.trim()) start++;
  let end = joined.length;
  while (end > start && !joined[end - 1]?.trim()) end--;
  return joined.slice(Math.max(start, end - maxLines), end).join('\n');
}
