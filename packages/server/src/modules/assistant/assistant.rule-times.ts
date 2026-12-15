import { AppError, ErrorCode, type RuleFrequency, type RuleSpec } from '@aw/shared';
import { foldDueTimes, nextRunAfter } from '../schedules/index.ts';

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

// 一次性延迟只在服务端接收时解释一次。日历按系统时区，间隔按 UTC 锚点。
export function planCheck(spec: RuleSpec, now: number, zone: string, used = 0) {
  const nextRunAt = nextCheck(spec.frequency, now, zone);
  if (
    !Number.isSafeInteger(nextRunAt) ||
    nextRunAt <= now ||
    (spec.endAt !== undefined && spec.endAt <= nextRunAt) ||
    (spec.maxRuns !== undefined && spec.maxRuns <= used)
  )
    throw new AppError(ErrorCode.AssistantRuleConflict, 'Rule time or limit has passed');
  const fixed =
    spec.frequency.kind === 'once'
      ? { ...spec, frequency: { kind: 'once' as const, at: new Date(nextRunAt).toISOString() } }
      : spec;
  return { spec: fixed, ...until(fixed, nextRunAt), zone };
}

export function until(spec: RuleSpec, nextRunAt: number | null) {
  const end = spec.endAt ?? null;
  return {
    nextRunAt: nextRunAt !== null && end !== null && nextRunAt >= end ? null : nextRunAt,
    wakeAt: end === null ? nextRunAt : Math.min(end, nextRunAt ?? end),
  };
}

export function dueCheck(frequency: RuleFrequency, first: number, now: number, zone: string) {
  switch (frequency.kind) {
    case 'interval': {
      const period = frequency.minutes * 60_000;
      const missed = Math.floor((now - first) / period);
      const dueAt = first + period * missed;
      return { dueAt, missed, next: dueAt + period };
    }
    case 'once':
      return { dueAt: first, missed: 0, next: null };
    default:
      return { ...foldDueTimes(frequency, first, now, zone), next: nextRunAfter(frequency, now, zone) };
  }
}
