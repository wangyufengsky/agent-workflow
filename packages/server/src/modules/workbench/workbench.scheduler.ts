import { type ScheduleFrequency, ScheduleFrequencyKind, type WorkbenchScheduleSetting } from '@aw/shared';
import type { Clock } from '../../core/clock.ts';
import type { Logger } from '../../core/logger.ts';
import { createScheduleTimer, foldDueTimes, nextRunAfter, type ScheduleTimer } from '../schedules/index.ts';
import { formatDateInTz, periodBoundsMs, weekRangeOf } from './workbench.date.ts';
import type { WorkbenchService } from './workbench.service.ts';

type SchedulerDeps = {
  clock: Clock;
  log: Logger;
  timeZone: string;
  settings: { get(key: 'workbench.scheduleDaily' | 'workbench.scheduleWeekly'): WorkbenchScheduleSetting };
  service: Pick<WorkbenchService, 'generateScheduledReport'>;
};

type SlotCursor = { key: string; lastDue: number };

type DueSlot = {
  key: string;
  freq: ScheduleFrequency;
  due: number;
  templateId: string;
};

function scheduleKey(cfg: WorkbenchScheduleSetting): string {
  return `${cfg.time}|${[...cfg.weekdays].sort((a, b) => a - b).join(',')}`;
}

/** Optional daily/weekly draft scheduler reusing the app's schedule timer (58 §7.2). Disabled by default. */
export function createWorkbenchScheduler(deps: SchedulerDeps): ScheduleTimer {
  let dailyCursor: SlotCursor | undefined;
  let weeklyCursor: SlotCursor | undefined;

  const dueFor = (
    kind: 'daily' | 'weekly',
    cfg: WorkbenchScheduleSetting,
    cursor: SlotCursor | undefined,
    now: number,
  ): DueSlot | undefined => {
    if (!cfg.enabled) return undefined;
    const key = scheduleKey(cfg);
    const freq: ScheduleFrequency = { kind: ScheduleFrequencyKind.Weekly, weekdays: cfg.weekdays, time: cfg.time };
    let after: number;
    if (cursor && cursor.key === key) {
      after = cursor.lastDue;
    } else if (kind === 'weekly') {
      // Catch up a missed weekly report once within the same week after restart (58 §7.2).
      const week = weekRangeOf(formatDateInTz(now, deps.timeZone));
      const { startMs } = periodBoundsMs(week.from, week.to, deps.timeZone);
      after = startMs - 1;
    } else {
      after = now - 60_000;
    }
    return { key, freq, due: nextRunAfter(freq, after, deps.timeZone), templateId: cfg.templateId };
  };

  return createScheduleTimer({
    clock: deps.clock,
    log: deps.log,
    nextDue: () => {
      const now = deps.clock.now();
      const candidates = [
        dueFor('daily', deps.settings.get('workbench.scheduleDaily'), dailyCursor, now)?.due,
        dueFor('weekly', deps.settings.get('workbench.scheduleWeekly'), weeklyCursor, now)?.due,
      ].filter((t): t is number => t !== undefined);
      return candidates.length === 0 ? undefined : Math.min(...candidates);
    },
    runDue: async () => {
      const now = deps.clock.now();
      const today = formatDateInTz(now, deps.timeZone);

      const daily = dueFor('daily', deps.settings.get('workbench.scheduleDaily'), dailyCursor, now);
      if (daily && daily.due <= now) {
        const { dueAt } = foldDueTimes(daily.freq, daily.due, now, deps.timeZone);
        dailyCursor = { key: daily.key, lastDue: dueAt };
        if (formatDateInTz(dueAt, deps.timeZone) === today) {
          await deps.service.generateScheduledReport({
            kind: 'daily',
            periodStart: today,
            periodEnd: today,
            templateId: daily.templateId,
          });
        }
      }

      const weekly = dueFor('weekly', deps.settings.get('workbench.scheduleWeekly'), weeklyCursor, now);
      if (weekly && weekly.due <= now) {
        const { dueAt } = foldDueTimes(weekly.freq, weekly.due, now, deps.timeZone);
        weeklyCursor = { key: weekly.key, lastDue: dueAt };
        const week = weekRangeOf(today);
        if (formatDateInTz(dueAt, deps.timeZone) >= week.from) {
          await deps.service.generateScheduledReport({
            kind: 'weekly',
            periodStart: week.from,
            periodEnd: week.to,
            templateId: weekly.templateId,
          });
        }
      }
    },
  });
}
