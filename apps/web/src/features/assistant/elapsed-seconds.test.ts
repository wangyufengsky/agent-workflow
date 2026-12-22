import { describe, expect, it } from 'vitest';
import { formatElapsedClock, formatToolDuration } from './elapsed-seconds.tsx';

describe('耗时格式化', () => {
  it('实时秒表按 m:ss 展示', () => {
    expect(formatElapsedClock(-500)).toBe('0:00');
    expect(formatElapsedClock(6_400)).toBe('0:06');
    expect(formatElapsedClock(134_000)).toBe('2:14');
  });

  it('已完成工具小于 1 秒时省略，长耗时按秒或分秒显示', () => {
    expect(formatToolDuration(420)).toBeNull();
    expect(formatToolDuration(4_620)).toBe('4.6s');
    expect(formatToolDuration(72_000)).toBe('1m 12s');
  });
});
