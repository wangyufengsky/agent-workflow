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
