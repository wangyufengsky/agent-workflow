import { AppError, ErrorCode, WORKBENCH_DATE_RE } from '@aw/shared';

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** Formats an epoch timestamp as YYYY-MM-DD in the given IANA time zone. */
export function formatDateInTz(ms: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(ms));
  const y = parts.find((p) => p.type === 'year')?.value ?? '1970';
  const m = parts.find((p) => p.type === 'month')?.value ?? '01';
  const d = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${y}-${m}-${d}`;
}

/** Formats an epoch timestamp as HH:MM in the given IANA time zone. */
export function formatTimeInTz(ms: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(ms));
  const h = parts.find((p) => p.type === 'hour')?.value ?? '00';
  const m = parts.find((p) => p.type === 'minute')?.value ?? '00';
  return `${h}:${m}`;
}

/** Shifts a YYYY-MM-DD date string by delta calendar days. */
export function shiftDate(date: string, deltaDays: number): string {
  const [y, m, d] = date.split('-').map(Number);
  const dt = new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, (d ?? 1) + deltaDays));
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

/** Returns Monday..Sunday bounds containing the given YYYY-MM-DD date. */
export function weekRangeOf(date: string): { from: string; to: string } {
  const [y, m, d] = date.split('-').map(Number);
  const dt = new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1));
  const day = dt.getUTCDay();
  const diffToMon = day === 0 ? -6 : 1 - day;
  return { from: shiftDate(date, diffToMon), to: shiftDate(date, diffToMon + 6) };
}

/** Returns ISO week label like `2026-W52`. */
export function isoWeekLabel(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  const dt = new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1));
  const dayNum = dt.getUTCDay() || 7;
  dt.setUTCDate(dt.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(dt.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((dt.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${dt.getUTCFullYear()}-W${pad2(weekNo)}`;
}

/** Validates period bounds and throws WORKBENCH_INVALID_PERIOD when invalid. */
export function assertValidPeriod(from: string, to: string): void {
  if (!WORKBENCH_DATE_RE.test(from) || !WORKBENCH_DATE_RE.test(to) || from > to) {
    throw new AppError(ErrorCode.WorkbenchInvalidPeriod, 'Invalid workbench date period', { from, to });
  }
}

/** Converts a local YYYY-MM-DD date range into inclusive epoch milliseconds `[startMs, endMs]`. */
export function periodBoundsMs(from: string, to: string, timeZone: string): { startMs: number; endMs: number } {
  assertValidPeriod(from, to);
  const startMs = localMidnightMs(from, timeZone);
  const endMs = localMidnightMs(shiftDate(to, 1), timeZone) - 1;
  return { startMs, endMs };
}

function localMidnightMs(date: string, timeZone: string): number {
  const [y, m, d] = date.split('-').map(Number);
  const approx = Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1, 0, 0, 0);
  // Adjust by the timezone's offset at that date (two passes handle DST boundaries cleanly).
  const offsetAt = (ts: number): number => {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).formatToParts(new Date(ts));
    const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? '0');
    const hour = get('hour') === 24 ? 0 : get('hour');
    const wallUtc = Date.UTC(get('year'), get('month') - 1, get('day'), hour, get('minute'), get('second'));
    return wallUtc - ts;
  };
  const first = approx - offsetAt(approx);
  return approx - offsetAt(first);
}
