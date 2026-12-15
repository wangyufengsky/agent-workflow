import type { RuleSpec } from '@aw/shared';
import { expect, it } from 'vitest';
import { localDate, ruleDraft, toRule } from './rule-draft.ts';

const now = Date.parse('2026-01-02T10:00:00Z');
const base: RuleSpec = {
  title: '核实情况',
  instruction: '对照近期结果',
  frequency: { kind: 'interval', minutes: 180 },
  maxRuns: 4,
  changesOnly: true,
};
it('保存和打开往返保持周期单位、指定时刻、截止和停止条件', () => {
  for (const frequency of [
    base.frequency,
    { kind: 'once', at: '2026-01-02T11:02:03.000Z' },
    { kind: 'interval', minutes: 37 },
    { kind: 'daily', time: '14:08' },
    { kind: 'weekly', time: '01:45', weekdays: [0, 1] },
  ] as const) {
    const item: RuleSpec = {
      ...base,
      frequency: frequency.kind === 'weekly' ? { ...frequency, weekdays: [...frequency.weekdays] } : frequency,
      maxRuns: frequency.kind === 'once' ? undefined : 4,
      endAt: now + 5 * 86400000,
      stopWhen: '恢复时停止',
    };
    expect(toRule(ruleDraft(item), now)).toEqual(item);
  }
});
it('周期切换为延迟只检查一次，忽略隐藏的次数，拒绝过去、无效与截止过早的时刻', () => {
  const draft = ruleDraft(base);
  expect(toRule({ ...draft, kind: 'delay', unit: 'days', count: '2' }, now)).toEqual({
    ...base,
    frequency: { kind: 'once', delaySeconds: 172800 },
    maxRuns: undefined,
  });
  for (const at of [localDate(now), localDate(now - 1000), '', '2027-02-30T10:00:00']) {
    expect(toRule({ ...draft, kind: 'at', at }, now)).toBeUndefined();
  }
  expect(toRule({ ...draft, end: localDate(now + 3600000) }, now)).toBeUndefined();
});
it('拒绝空周、负数、零、小数和超长周期', () => {
  const draft = ruleDraft(base);
  expect(toRule({ ...draft, kind: 'weekly', days: [] }, now)).toBeUndefined();
  for (const count of ['0', '-1', '1.5', '8785', '']) expect(toRule({ ...draft, count }, now)).toBeUndefined();
});

const reference = Date.parse('2026-01-05T10:00:00Z');
it('R6 每天 16:00，今天 12:00 截止，及刚好到首次的半开边界', () => {
  const d = { ...ruleDraft(base), kind: 'daily' as const, time: '16:00' };
  for (const end of ['2026-01-05T12:00', '2026-01-05T16:00'])
    expect(toRule({ ...d, end }, reference, 'UTC')).toBeUndefined();
  expect(toRule({ ...d, end: '2026-01-05T16:00:01' }, reference, 'UTC')?.endAt).toBe(
    Date.parse('2026-01-05T16:00:01Z'),
  );
});
it('R6 多选星期按服务端时区，今天已过跨周，缺失时刻前移，重复时刻取第一次', () => {
  const d = ruleDraft(base);
  for (const [now, zone, time, days, end] of [
    ['2026-01-05T10:00:00Z', 'Asia/Shanghai', '16:00', [1, 3], '2026-01-07T16:00'],
    ['2026-01-09T16:01:00Z', 'UTC', '16:00', [1, 5], '2026-01-12T16:00'],
    ['2026-03-08T04:30:00Z', 'America/New_York', '02:30', [0], '2026-03-08T03:30'],
    ['2026-11-01T04:00:00Z', 'America/New_York', '01:30', [0], '2026-11-01T01:30'],
  ] as const) {
    const input = { ...d, kind: 'weekly' as const, time, days: [...days], end };
    expect(toRule(input, Date.parse(now), zone)).toBeUndefined();
    expect(toRule({ ...input, end: end + ':01' }, Date.parse(now), zone)).toBeDefined();
  }
});
