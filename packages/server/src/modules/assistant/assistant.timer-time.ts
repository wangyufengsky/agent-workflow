import {
  AppError,
  ErrorCode,
  SessionScheduleKind as Kind,
  SESSION_WAIT_MAX_MS,
  SESSION_WAIT_MIN_MS,
  type SessionWaitInput,
} from '@aw/shared';
import { CronExpressionParser } from 'cron-parser';
import { z } from 'zod';

const MINUTE = 60_000;
const iso = z.iso.datetime({ offset: true, local: true });

function timestamp(spec: string) {
  if (/^\d+$/.test(spec)) return Number(spec);
  return iso.safeParse(spec).success ? Date.parse(spec) : Number.NaN;
}

export function waitWakeAt({ delaySeconds, until }: SessionWaitInput, now: number): number {
  if ((delaySeconds === undefined) === (until === undefined))
    throw new AppError(ErrorCode.ValidationFailed, 'Specify either delaySeconds or until');
  const at = until === undefined ? now + Number(delaySeconds) * 1000 : timestamp(until);
  if (!Number.isSafeInteger(at) || at - now < SESSION_WAIT_MIN_MS || at - now > SESSION_WAIT_MAX_MS)
    throw new AppError(ErrorCode.ValidationFailed, 'Wait must be between five seconds and seven days');
  return at;
}

function invalidSpec(reason: string) {
  return new AppError(ErrorCode.ValidationFailed, reason, { issues: [{ path: ['spec'], message: reason }] });
}

/** 恢复时从原定时间跳过错过的周期，保留原有相位；cron 使用机器本地时区。 */
export function nextSessionRun(kind: Kind, spec: string, now: number, timeZone: string, anchor = now) {
  if (kind === Kind.Once) {
    const at = timestamp(spec);
    if (Number.isNaN(new Date(at).getTime()) || at <= now)
      throw invalidSpec('Use a future ISO time or millisecond timestamp');
    return at;
  }
  if (kind === Kind.Interval) {
    const period = Number(spec) * MINUTE;
    const at = anchor + (Math.floor((now - anchor) / period) + 1) * period;
    if (!/^\d+$/.test(spec) || period < MINUTE || Number.isNaN(new Date(at).getTime()))
      throw invalidSpec('Use a positive whole number of minutes');
    return at;
  }
  const fields = spec.split(/\s+/);
  if (
    fields.length !== 5 ||
    fields.some(
      (field) =>
        !/^[0-9*,/-]+$/.test(
          field.replace(/(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|sun|mon|tue|wed|thu|fri|sat)/gi, '0'),
        ),
    )
  )
    throw invalidSpec('Use a five-field cron expression');
  try {
    return CronExpressionParser.parse(spec, { currentDate: new Date(now), tz: timeZone })
      .next()
      .getTime();
  } catch (error) {
    throw invalidSpec(error instanceof Error ? error.message : 'Invalid cron expression');
  }
}
