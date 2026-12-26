import { BUILTIN_DAILY_STANDARD_TEMPLATE_ID, BUILTIN_WEEKLY_TECH_TEMPLATE_ID } from '@aw/shared';
import { pino } from 'pino';
import { expect, it, vi } from 'vitest';
import { createFakeClock } from '../../../test/helpers/clock.ts';
import { createWorkbenchScheduler } from './workbench.scheduler.ts';

function setup(start: string, kind: 'daily' | 'weekly') {
  const clock = createFakeClock(Date.parse(start));
  const generateScheduledReport = vi.fn(async () => {});
  const scheduler = createWorkbenchScheduler({
    clock,
    timeZone: 'UTC',
    log: pino({ enabled: false }),
    settings: {
      get: (key) =>
        key === 'workbench.scheduleDaily'
          ? {
              enabled: kind === 'daily',
              weekdays: [1, 2, 3, 4, 5],
              time: '18:30',
              templateId: BUILTIN_DAILY_STANDARD_TEMPLATE_ID,
            }
          : { enabled: kind === 'weekly', weekdays: [5], time: '19:00', templateId: BUILTIN_WEEKLY_TECH_TEMPLATE_ID },
    },
    service: { generateScheduledReport },
  });
  scheduler.start();
  return {
    generateScheduledReport,
    scheduler,
    async advance(ms: number) {
      clock.advance(ms);
      await scheduler.settled();
    },
  };
}

it('到点后记录已处理的槽位，随后 65 秒不重复取证', async () => {
  const { generateScheduledReport, scheduler, advance } = setup('2026-12-25T18:29:30Z', 'daily');
  try {
    for (let i = 0; i < 19; i++) await advance(5_000);
    expect(generateScheduledReport).toHaveBeenCalledExactlyOnceWith({
      kind: 'daily',
      periodStart: '2026-12-25',
      periodEnd: '2026-12-25',
      templateId: BUILTIN_DAILY_STANDARD_TEMPLATE_ID,
    });
  } finally {
    scheduler.stop();
  }
});

it('周六重启只补当周错过的周报，不跨天补日报', async () => {
  for (const kind of ['daily', 'weekly'] as const) {
    const { generateScheduledReport, scheduler, advance } = setup('2026-12-26T09:00:00Z', kind);
    try {
      await advance(1_000);
      await advance(60_000);
      if (kind === 'daily') expect(generateScheduledReport).not.toHaveBeenCalled();
      else
        expect(generateScheduledReport).toHaveBeenCalledExactlyOnceWith({
          kind: 'weekly',
          periodStart: '2026-12-21',
          periodEnd: '2026-12-27',
          templateId: BUILTIN_WEEKLY_TECH_TEMPLATE_ID,
        });
    } finally {
      scheduler.stop();
    }
  }
});
