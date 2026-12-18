import { ErrorCode, type SessionScheduleKind, type SessionWaitInput } from '@aw/shared';
import { expect, it } from 'vitest';
import { nextSessionRun, waitWakeAt } from './assistant.timer-time.ts';

const now = Date.parse('2026-12-18T01:00:00Z');
const zone = 'Asia/Shanghai';
const minute = 60_000;

it('一次任务接受 ISO 或毫秒时间，按分钟间隔跳过休眠错过的周期', () => {
  const target = now + minute;
  expect(nextSessionRun('once', '2026-12-18T09:01:00+08:00', now, zone)).toBe(target);
  expect(nextSessionRun('once', String(target), now, zone)).toBe(target);
  expect(nextSessionRun('interval', '5', now, zone)).toBe(now + 5 * minute);
  expect(nextSessionRun('interval', '5', now + 18 * minute, zone, now)).toBe(now + 20 * minute);
});

it('五段 cron 严格晚于本地当前时间，周末、跨月和夏令时换算正确', () => {
  expect(nextSessionRun('cron', '0 9 * * MON-FRI', now, zone)).toBe(Date.parse('2026-12-21T01:00Z'));
  expect(nextSessionRun('cron', '*/15 * * * *', now, zone)).toBe(now + 15 * minute);
  expect(nextSessionRun('cron', '0 9 1 * *', now, zone)).toBe(Date.parse('2027-01-01T01:00Z'));
  const fri = Date.parse('2026-03-06T14:00Z');
  expect(nextSessionRun('cron', '0 9 * * 1-5', fri, 'America/New_York')).toBe(Date.parse('2026-03-09T13:00Z'));
});

const invalid: [SessionScheduleKind, string][] = [
  ['once', String(now)],
  ['once', '2026-02-30T08:00Z'],
  ['once', 'invalid'],
  ['interval', '0'],
  ['interval', '2.5'],
  ['interval', '-1'],
  ['interval', '99999999999999'],
  ['cron', '@hourly'],
  ['cron', '* * * * * *'],
  ['cron', '60 8 * * *'],
  ['cron', '*/0 * * * *'],
  ['cron', '5 10 L * *'],
];
it.each(invalid)('非法 %s 规格 %s 返回 VALIDATION_FAILED', (kind, spec) => {
  expect(() => nextSessionRun(kind, spec, now, zone)).toThrow(
    expect.objectContaining({ code: ErrorCode.ValidationFailed }),
  );
});

it('等待参数二选一，5 秒到 7 天两端都可以', () => {
  const wake = (v: Omit<SessionWaitInput, 'reason'>) => waitWakeAt({ ...v, reason: 'watch' }, now);
  expect(wake({ delaySeconds: 5 })).toBe(now + 5000);
  expect(wake({ until: '2026-12-25T01:00:00Z' })).toBe(now + 7 * 86400000);
  for (const bad of [
    {},
    { delaySeconds: 5, until: 'later' },
    { delaySeconds: 4 },
    { delaySeconds: 604801 },
    { until: 'now' },
  ])
    expect(() => wake(bad)).toThrow(expect.objectContaining({ code: ErrorCode.ValidationFailed }));
});
