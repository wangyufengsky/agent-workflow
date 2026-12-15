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
