import { ScheduleFrequencyKind, WorkbenchReportStatus, WorkbenchReportTrigger } from '@aw/shared';
import type { Clock } from '../../core/clock.ts';
import type { Logger } from '../../core/logger.ts';
import { createScheduleTimer, nextRunAfter, type ScheduleTimer } from '../schedules/index.ts';
import type { SettingsService } from '../settings/index.ts';
import { formatDateInTz, weekRangeOf } from './workbench.date.ts';
import type { WorkbenchService } from './workbench.service.ts';

type SchedulerDeps = {
  clock: Clock;
  log: Logger;
  timeZone: string;
  settings: SettingsService;
  service: WorkbenchService;
};

/** Optional daily/weekly draft scheduler reusing the app's schedule timer (58 §7.2). Disabled by default. */
export function createWorkbenchScheduler(deps: SchedulerDeps): ScheduleTimer {
  const nextDailyDue = (now: number): number | undefined => {
    const cfg = deps.settings.get('workbench.scheduleDaily');
    if (!cfg.enabled) return undefined;
    return nextRunAfter(
      { kind: ScheduleFrequencyKind.Weekly, weekdays: cfg.weekdays, time: cfg.time },
      now - 60_000,
      deps.timeZone,
    );
  };
  const nextWeeklyDue = (now: number): number | undefined => {
    const cfg = deps.settings.get('workbench.scheduleWeekly');
    if (!cfg.enabled) return undefined;
    return nextRunAfter(
      { kind: ScheduleFrequencyKind.Weekly, weekdays: cfg.weekdays, time: cfg.time },
      now - 60_000,
      deps.timeZone,
    );
  };

  return createScheduleTimer({
    clock: deps.clock,
    log: deps.log,
    nextDue: () => {
      const now = deps.clock.now();
      const candidates = [nextDailyDue(now), nextWeeklyDue(now)].filter((t): t is number => t !== undefined);
      return candidates.length === 0 ? undefined : Math.min(...candidates);
    },
    runDue: async () => {
      const now = deps.clock.now();
      const today = formatDateInTz(now, deps.timeZone);

      const daily = deps.settings.get('workbench.scheduleDaily');
      if (daily.enabled) {
        const due = nextRunAfter(
          { kind: ScheduleFrequencyKind.Weekly, weekdays: daily.weekdays, time: daily.time },
          now - 300_000,
          deps.timeZone,
        );
        if (due <= now && formatDateInTz(due, deps.timeZone) === today) {
          await maybeGenerate(deps, 'daily', today, today, daily.templateId);
        }
      }

      const weekly = deps.settings.get('workbench.scheduleWeekly');
      if (weekly.enabled) {
        const due = nextRunAfter(
          { kind: ScheduleFrequencyKind.Weekly, weekdays: weekly.weekdays, time: weekly.time },
          now - 300_000,
          deps.timeZone,
        );
        const week = weekRangeOf(today);
        if (due <= now && formatDateInTz(due, deps.timeZone) >= week.from) {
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
  if (existing?.status === WorkbenchReportStatus.Finalized) return;

  const activity = await deps.service.getActivity({ from: periodStart, to: periodEnd, includeExcluded: false });
  const todos = deps.service.listTodos({ from: periodStart, to: periodEnd });
  if (activity.total === 0 && todos.length === 0) return;

  // Idempotent skip if a draft was already produced recently with no newer activity.
  if (
    existing &&
    activity.items.every((a) => a.at <= existing.updatedAt) &&
    todos.every((t) => t.updatedAt <= existing.updatedAt)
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
