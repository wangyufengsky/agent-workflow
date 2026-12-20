import { describe, expect, it } from 'vitest';
import { buildFtsOrTrigramQuery, buildFtsTrigramQuery, extractSnippet } from './fts.ts';

describe('SQLite FTS5 trigram query helpers', () => {
  it('builds quoted AND expressions when every token has at least 3 Unicode characters', () => {
    expect(buildFtsTrigramQuery('四舍五入')).toBe('"四舍五入"');
    expect(buildFtsTrigramQuery('refund rounding')).toBe('"refund" "rounding"');
    expect(buildFtsTrigramQuery('say "hi"')).toBe('"say" """hi"""');
  });

  it('returns null when any token is shorter than 3 characters so callers fall back to substring matching', () => {
    expect(buildFtsTrigramQuery('')).toBeNull();
    expect(buildFtsTrigramQuery('   ')).toBeNull();
    expect(buildFtsTrigramQuery('退款')).toBeNull();
    expect(buildFtsTrigramQuery('db query')).toBeNull();
  });

  it('builds bounded OR expressions for memory recall and deduplicates case-insensitively', () => {
    expect(buildFtsOrTrigramQuery(['ab', '退款', '四舍五入', 'Refund', 'refund', 'rounding'], 2)).toBe(
      '"四舍五入" OR "Refund"',
    );
    expect(buildFtsOrTrigramQuery(['a', 'bb'])).toBeNull();
  });

  it('centers extracted snippets around the matched substring', () => {
    const text = `${'前文内容'.repeat(20)}关键四舍五入规则说明${'后文内容'.repeat(20)}`;
    const snippet = extractSnippet(text, '四舍五入', 8, 12);
    expect(snippet).toContain('关键四舍五入规则说明');
    expect(snippet.startsWith('…')).toBe(true);
    expect(snippet.endsWith('…')).toBe(true);
  });
});
