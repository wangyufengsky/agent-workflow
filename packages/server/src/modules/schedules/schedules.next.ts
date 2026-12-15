import { nextRunAfter, type ScheduleFrequency } from '@aw/shared';

export { nextRunAfter } from '@aw/shared';

/**
 * The scheduled time a due schedule now runs for: the latest one up to `now`, starting from `nextRunAt`; the earlier
 * ones are folded into it as missed (22 §4, D91).
 */
export function foldDueTimes(
  frequency: ScheduleFrequency,
  nextRunAt: number,
  now: number,
  timeZone: string,
): { dueAt: number; missed: number } {
  let dueAt = nextRunAt;
  let missed = 0;
  for (let at = nextRunAfter(frequency, dueAt, timeZone); at <= now; at = nextRunAfter(frequency, at, timeZone)) {
    dueAt = at;
    missed++;
  }
  return { dueAt, missed };
}
