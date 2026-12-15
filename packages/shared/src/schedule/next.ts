import type { ScheduleFrequency } from '../contracts/api/schedules.ts';
import type { RuleFrequency } from '../contracts/api/session-rules.ts';
import { scheduleRunsOn, scheduleTimesOfDay } from './schedule.ts';
import { addDays, localDateIn, weekdayOf, zonedInstant } from './time-zone.ts';

/** A weekly schedule runs at least once in any eight consecutive days, counting the day before `after`. */
const DAYS_SEARCHED = 9;

/** The first time after `after` a schedule runs, on the wall clock of `timeZone` (22 §2, D90). */
export function nextRunAfter(frequency: ScheduleFrequency, after: number, timeZone: string): number {
  // From the day before: a time the clocks skip can move a run of that day past midnight.
  const first = addDays(localDateIn(timeZone)(after), -1);
  const times = scheduleTimesOfDay(frequency);
  for (let day = 0; day < DAYS_SEARCHED; day++) {
    const date = addDays(first, day);
    if (!scheduleRunsOn(frequency, weekdayOf(date))) continue;
    // A skipped time moves on and may pass a later one of the same day: the earliest instant wins.
    const later = times.map((minutes) => zonedInstant(date, minutes, timeZone)).filter((at) => at > after);
    if (later.length > 0) return Math.min(...later);
  }
  throw new Error(`No run of ${JSON.stringify(frequency)} within ${DAYS_SEARCHED} days`);
}

export function nextCheck(frequency: RuleFrequency, after: number, zone: string) {
  switch (frequency.kind) {
    case 'interval':
      return after + frequency.minutes * 60_000;
    case 'once':
      return frequency.at ? Date.parse(frequency.at) : after + (frequency.delaySeconds ?? 0) * 1000;
    default:
      return nextRunAfter(frequency, after, zone);
  }
}

export function previewCheck(frequency: RuleFrequency, now: number, zone: string, endAt?: number) {
  const first = nextCheck(frequency, now, zone);
  const next = frequency.kind === 'once' ? null : nextCheck(frequency, first, zone);
  return {
    first,
    next: next !== null && endAt !== undefined && next >= endAt ? null : next,
    conflict: endAt !== undefined && endAt <= first,
  };
}
