import {
  type ScheduleFrequency,
  ScheduleFrequencyKind,
  WorkbenchReportStatus,
  WorkbenchReportTrigger,
  type WorkbenchScheduleSetting,
} from '@aw/shared';
import type { Clock } from '../../core/clock.ts';
import type { Logger } from '../../core/logger.ts';
import { createScheduleTimer, foldDueTimes, nextRunAfter, type ScheduleTimer } from '../schedules/index.ts';
import type { SettingsService } from '../settings/index.ts';
import { formatDateInTz, periodBoundsMs, weekRangeOf } from './workbench.date.ts';
import type { WorkbenchService } from './workbench.service.ts';

type SchedulerDeps = {
  clock: Clock;
  log: Logger;
  timeZone: string;
  settings: SettingsService;
  service: WorkbenchService;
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
          await maybeGenerate(deps, 'daily', today, today, daily.templateId);
        }
      }

      const weekly = dueFor('weekly', deps.settings.get('workbench.scheduleWeekly'), weeklyCursor, now);
      if (weekly && weekly.due <= now) {
        const { dueAt } = foldDueTimes(weekly.freq, weekly.due, now, deps.timeZone);
        weeklyCursor = { key: weekly.key, lastDue: dueAt };
        const week = weekRangeOf(today);
        if (formatDateInTz(dueAt, deps.timeZone) >= week.from) {
          await maybeGenerate(deps, 'weekly', week.from, week.to, weekly.templateId);
        }
      }
    },
  });
}

async function maybeGenerate(
  deps: SchedulerDeps,
  kind: 'daily' | 'weekly',
  periodStart: string,
  periodEnd: string,
  templateId: string,
): Promise<void> {
  const existing = deps.service.findReportByPeriod(kind, periodStart, periodEnd);
  if (existing?.status === WorkbenchReportStatus.Finalized || existing?.manuallyEdited) return;

  const activity = await deps.service.getActivity({ from: periodStart, to: periodEnd, includeExcluded: false });
  const todos = deps.service.listTodos({ from: periodStart, to: periodEnd });
  const journals = deps.service.listJournalsInRange(periodStart, periodEnd).filter((j) => j.content.trim().length > 0);
  if (activity.total === 0 && todos.length === 0 && journals.length === 0) return;

  // Idempotent skip if a draft was already produced recently with no newer activity, todos, or journals.
  if (
    existing &&
    activity.items.every((a) => a.at <= existing.updatedAt) &&
    todos.every((t) => t.updatedAt <= existing.updatedAt) &&
    journals.every((j) => j.updatedAt <= existing.updatedAt)
  ) {
    return;
  }

  try {
    await deps.service.generateReport(
      {
        kind,
        periodStart,
        periodEnd,
        templateId,
        ...(existing ? { reportId: existing.id } : {}),
        useAi: true,
      },
      WorkbenchReportTrigger.Schedule,
    );
  } catch (err) {
    deps.log.warn({ err, kind, periodStart, periodEnd }, 'workbench scheduled draft failed');
  }
}
