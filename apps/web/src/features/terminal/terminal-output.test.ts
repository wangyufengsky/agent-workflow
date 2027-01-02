import { describe, expect, it } from 'vitest';
import { extractRecentTerminalOutput } from './terminal-output.ts';

describe('extractRecentTerminalOutput', () => {
  it('joins soft-wrapped lines and trims outer blank lines', () => {
    expect(
      extractRecentTerminalOutput([
        { text: '   ' },
        { text: 'error: long ' },
        { text: 'message here', wrapped: true },
        { text: 'exit code 1' },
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
