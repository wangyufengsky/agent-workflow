import { describe, expect, it } from 'vitest';
import type { ThemedToken } from './highlight.ts';
import { computeInlineDiffRanges, splitTextByRanges, splitTokensByRanges } from './inline-diff.ts';

function token(content: string, offset: number, color?: string, fontStyle?: number): ThemedToken {
  return {
    content,
    offset,
    ...(color !== undefined ? { color } : {}),
    ...(fontStyle !== undefined ? { fontStyle } : {}),
  };
}

describe('词级内联差异高亮', () => {
  it('相同行返回空区间', () => {
    expect(computeInlineDiffRanges('const a = 1;', 'const a = 1;')).toEqual({
      oldRanges: [],
      newRanges: [],
    });
  });

  it('单处词修改返回两侧精确区间并可切分纯文本', () => {
    const oldText = 'const timeout = 3000;';
    const newText = 'const timeout = 5000;';
    const { oldRanges, newRanges } = computeInlineDiffRanges(oldText, newText);

    expect(oldRanges).toEqual([[16, 20]]);
    expect(newRanges).toEqual([[16, 20]]);
    expect(splitTextByRanges(oldText, oldRanges)).toEqual([
      { text: 'const timeout = ', changed: false },
      { text: '3000', changed: true },
      { text: ';', changed: false },
    ]);
    expect(splitTextByRanges(newText, newRanges)).toEqual([
      { text: 'const timeout = ', changed: false },
      { text: '5000', changed: true },
      { text: ';', changed: false },
    ]);
  });

  it('多处词修改返回多个互不重叠的区间', () => {
    const oldText = 'function greet(name: string) { return hi(name); }';
    const newText = 'function greet(user: string) { return hello(user); }';
    const { oldRanges, newRanges } = computeInlineDiffRanges(oldText, newText);

    expect(oldRanges.map(([s, e]) => oldText.slice(s, e))).toEqual(['name', 'hi', 'name']);
    expect(newRanges.map(([s, e]) => newText.slice(s, e))).toEqual(['user', 'hello', 'user']);
  });

  it('跨 Shiki token 边界切分时保留样式并按行内坐标对齐', () => {
    // Document-relative offsets intentionally non-zero to verify line-relative slicing.
    const t1 = token('foo', 120, 'var(--syntax-token-function)', 2);
    const t2 = token('Bar', 123, 'var(--syntax-token-constant)');
    const t3 = token('()', 126, 'var(--syntax-token-punctuation)');

    const segments = splitTokensByRanges([t1, t2, t3], [[1, 5]]);
    expect(segments).toEqual([
      { token: t1, content: 'f', changed: false },
      { token: t1, content: 'oo', changed: true },
      { token: t2, content: 'Ba', changed: true },
      { token: t2, content: 'r', changed: false },
      { token: t3, content: '()', changed: false },
    ]);
  });

  it('几乎整行重写（改动比例超过 75%）时回退为空区间', () => {
    const oldText = 'return computeAlpha(value);';
    const newText = 'throw new Error("invalid state");';
    expect(computeInlineDiffRanges(oldText, newText)).toEqual({
      oldRanges: [],
      newRanges: [],
    });
  });

  it('任一行超过 800 字符时回退为空区间', () => {
    const longPrefix = 'x'.repeat(800);
    expect(computeInlineDiffRanges(`${longPrefix}1`, `${longPrefix}2`)).toEqual({
      oldRanges: [],
      newRanges: [],
    });
  });
});
