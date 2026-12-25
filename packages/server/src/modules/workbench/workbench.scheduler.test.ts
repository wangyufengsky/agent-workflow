import { BUILTIN_DAILY_STANDARD_TEMPLATE_ID, BUILTIN_WEEKLY_TECH_TEMPLATE_ID } from '@aw/shared';
import { expect, it, vi } from 'vitest';
import { createFakeClock } from '../../../test/helpers/clock.ts';
import type { Logger } from '../../core/logger.ts';
import type { SettingsService } from '../settings/index.ts';
import { createWorkbenchScheduler } from './workbench.scheduler.ts';
import type { WorkbenchService } from './workbench.service.ts';

const noopLog = {
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
  child: () => noopLog,
} as unknown as Logger;

it('到点后记录已处理的调度槽位，在随后 65 秒内即使无活动也不会重复触发活动聚合', async () => {
  // 2026-12-25 18:29:30 UTC (Friday, iso weekday 5)
  const start = Date.parse('2026-12-25T18:29:30.000Z');
  const clock = createFakeClock(start);

  const settings = {
    get: (key: string) => {
      if (key === 'workbench.scheduleDaily') {
        return {
          enabled: true,
          weekdays: [1, 2, 3, 4, 5],
          time: '18:30',
          templateId: BUILTIN_DAILY_STANDARD_TEMPLATE_ID,
        };
      }
      return {
        enabled: false,
        weekdays: [5],
        time: '19:00',
        templateId: BUILTIN_WEEKLY_TECH_TEMPLATE_ID,
      };
    },
  } as unknown as SettingsService;

  const getActivity = vi.fn(async () => ({ items: [], total: 0, truncated: false }));
  const generateReport = vi.fn();
  const service = {
    findReportByPeriod: vi.fn(() => null),
    getActivity,
    listTodos: vi.fn(() => []),
    listJournalsInRange: vi.fn(() => []),
    generateReport,
  } as unknown as WorkbenchService;

  const scheduler = createWorkbenchScheduler({ clock, log: noopLog, timeZone: 'UTC', settings, service });
  scheduler.start();
  try {
    // Advance past 18:30:00 and across the entire next 65 seconds in small increments.
    for (let i = 0; i < 19; i++) {
      clock.advance(5_000);
      await scheduler.settled();
    }
    expect(getActivity).toHaveBeenCalledTimes(1);
    expect(generateReport).toHaveBeenCalledTimes(0);
  } finally {
    scheduler.stop();
    await scheduler.settled();
  }
});

it('仅有非空工作志时仍会触发定时日报，且工作志更新后会重新生成草稿', async () => {
  const start = Date.parse('2026-12-25T18:29:50.000Z');
  const clock = createFakeClock(start);
  const settings = {
    get: (key: string) => {
      if (key === 'workbench.scheduleDaily') {
        return {
          enabled: true,
          weekdays: [1, 2, 3, 4, 5],
          time: '18:30',
          templateId: BUILTIN_DAILY_STANDARD_TEMPLATE_ID,
        };
      }
      return {
        enabled: false,
        weekdays: [5],
        time: '19:00',
        templateId: BUILTIN_WEEKLY_TECH_TEMPLATE_ID,
      };
    },
  } as unknown as SettingsService;

  const journalUpdatedAt = start + 1_000;
  const generateReport = vi.fn(async () => ({}));
  const service1 = {
    findReportByPeriod: vi.fn(() => null),
    getActivity: vi.fn(async () => ({ items: [], total: 0, truncated: false })),
    listTodos: vi.fn(() => []),
    listJournalsInRange: vi.fn(() => [
      { date: '2026-12-25', content: '客户沟通纪要', excludedActivityKeys: [], updatedAt: journalUpdatedAt },
    ]),
    generateReport,
  } as unknown as WorkbenchService;

  const s1 = createWorkbenchScheduler({ clock, log: noopLog, timeZone: 'UTC', settings, service: service1 });
  s1.start();
  try {
    clock.advance(15_000);
    await s1.settled();
    expect(generateReport).toHaveBeenCalledTimes(1);
  } finally {
    s1.stop();
    await s1.settled();
  }

  // Case 2: existing draft is older than the updated journal -> regenerate.
  const clock2 = createFakeClock(start);
  const generateReport2 = vi.fn(async () => ({}));
  const service2 = {
    findReportByPeriod: vi.fn(() => ({
      id: 'r-1',
      status: 'draft',
      updatedAt: start - 10_000,
    })),
    getActivity: vi.fn(async () => ({ items: [], total: 0, truncated: false })),
    listTodos: vi.fn(() => []),
    listJournalsInRange: vi.fn(() => [
      { date: '2026-12-25', content: '补充线下排查结论', excludedActivityKeys: [], updatedAt: start + 2_000 },
    ]),
    generateReport: generateReport2,
  } as unknown as WorkbenchService;

  const s2 = createWorkbenchScheduler({ clock: clock2, log: noopLog, timeZone: 'UTC', settings, service: service2 });
  s2.start();
  try {
    clock2.advance(15_000);
    await s2.settled();
    expect(generateReport2).toHaveBeenCalledTimes(1);
  } finally {
    s2.stop();
    await s2.settled();
  }
});

it('错过周五周报后于周六重启，会在当周补跑一次且不会重复触发', async () => {
  // 2026-12-26 09:00:00 UTC (Saturday); weekly schedule is Friday (5) at 19:00.
  const clock = createFakeClock(Date.parse('2026-12-26T09:00:00.000Z'));
  const settings = {
    get: (key: string) => {
      if (key === 'workbench.scheduleWeekly') {
        return {
          enabled: true,
          weekdays: [5],
          time: '19:00',
          templateId: BUILTIN_WEEKLY_TECH_TEMPLATE_ID,
        };
      }
      return {
        enabled: false,
        weekdays: [1, 2, 3, 4, 5],
        time: '18:30',
        templateId: BUILTIN_DAILY_STANDARD_TEMPLATE_ID,
      };
    },
  } as unknown as SettingsService;

  const generateReport = vi.fn(async () => ({}));
  const service = {
    findReportByPeriod: vi.fn(() => null),
    getActivity: vi.fn(async () => ({ items: [], total: 0, truncated: false })),
    listTodos: vi.fn(() => []),
    listJournalsInRange: vi.fn(() => [
      { date: '2026-12-25', content: '本周完成核心联调', excludedActivityKeys: [], updatedAt: Date.now() },
    ]),
    generateReport,
  } as unknown as WorkbenchService;

  const scheduler = createWorkbenchScheduler({ clock, log: noopLog, timeZone: 'UTC', settings, service });
  scheduler.start();
  try {
    clock.advance(1_000);
    await scheduler.settled();
    clock.advance(60_000);
    await scheduler.settled();
    expect(generateReport).toHaveBeenCalledTimes(1);
    expect(generateReport).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'weekly',
        periodStart: '2026-12-21',
        periodEnd: '2026-12-27',
      }),
      expect.anything(),
    );
  } finally {
    scheduler.stop();
    await scheduler.settled();
  }
});
