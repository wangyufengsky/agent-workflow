import { needsSpecificCheck, type RuleSpec } from '@aw/shared';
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

it('R-D 外部检查只提交可由实际观察判定的单次条件', () => {
  const draft = ruleDraft({ ...base, check: { kind: 'service', id: 'health', url: 'https://example.invalid/ready' } });
  for (const stopWhen of ['恢复时停止', 'HTTP 503', '首次 HTTP 502 就通知并停止', '服务不可用'])
    expect(toRule({ ...draft, stopWhen }, now)?.stopWhen).toBe(stopWhen);
  for (const stopWhen of ['连续两次超时', 'HTTP 200 或 201', 'HTTP 403', '未出现 HTTP 503'])
    expect(toRule({ ...draft, stopWhen }, now)).toBeUndefined();
  expect(toRule({ ...draft, targetKind: 'build', stopWhen: 'HTTP 200' }, now)).toBeUndefined();
});

it('R-D 核对每个事实来源，项目近况和普通提醒仍可直接安排', () => {
  for (const instruction of [
    '核对 Git 工作区是否干净，干净后报告提交号',
    '检查最近任务是否有进展',
    '查看本地时间和时区',
    '明天提醒我给同事打电话',
    '检查构建，只汇报变化',
  ])
    expect(needsSpecificCheck({ ...base, instruction })).toBe(false);
  for (const instruction of [
    '检查支付通道的响应延时，同时附上近期任务',
    '查看未知对象的处理结果',
    '查看 Git 分支，并核对上游订单有没有完成',
  ])
    expect(needsSpecificCheck({ ...base, instruction })).toBe(true);
});
