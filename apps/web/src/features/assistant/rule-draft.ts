import { type RuleFrequency, type RuleSpec, ruleSpecSchema } from '@aw/shared';
import type { RULES_COPY } from '../../copy/session-rules.ts';

type Kind = keyof typeof RULES_COPY.kind;
type Unit = keyof typeof RULES_COPY.unit;
const factors = { seconds: 1, minutes: 60, hours: 3600, days: 86400 };
export function localDate(ms: number) {
  return new Date(ms - new Date(ms).getTimezoneOffset() * 60_000).toISOString().slice(0, 19);
}
function localTime(value: string) {
  const timestamp = Date.parse(value);
  // 无效日历日期或切换夏令时跳过的本地时刻不能自动平移。
  if (!Number.isFinite(timestamp) || localDate(timestamp) !== (value.length === 16 ? value + ':00' : value)) return NaN;
  return timestamp;
}
export function ruleDraft(spec?: RuleSpec) {
  const f = spec?.frequency;
  const once = f?.kind === 'once',
    hours = f?.kind === 'interval' && f.minutes % 60 === 0;
  const kind: Kind = once
    ? f.at
      ? 'at'
      : 'delay'
    : f?.kind === 'interval'
      ? hours
        ? 'hours'
        : 'minutes'
      : (f?.kind ?? 'hours');
  const count = once ? (f.delaySeconds ?? 1) : f?.kind === 'interval' ? f.minutes / (hours ? 60 : 1) : 1;
  return {
    title: spec?.title ?? '',
    instruction: spec?.instruction ?? '',
    kind: kind as Kind,
    unit: (once ? 'seconds' : 'minutes') as Unit,
    count: String(count),
    time: f && 'time' in f ? f.time : '09:00',
    days: f?.kind === 'weekly' ? f.weekdays : [1],
    at: once && f.at ? localDate(Date.parse(f.at)) : '',
    end: spec?.endAt ? localDate(spec.endAt) : '',
    max: String(spec?.maxRuns ?? ''),
    stopWhen: spec?.stopWhen ?? '',
    changesOnly: spec?.changesOnly ?? true,
  };
}
export type RuleDraft = ReturnType<typeof ruleDraft>;
export function toRule(d: RuleDraft, now: number) {
  const count = Number(d.count),
    endAt = d.end ? localTime(d.end) : undefined,
    maxRuns = d.kind !== 'delay' && d.kind !== 'at' && d.max ? Number(d.max) : undefined;
  let frequency: RuleFrequency;
  let first = now;
  switch (d.kind) {
    case 'delay':
      frequency = { kind: 'once', delaySeconds: count * factors[d.unit] };
      first += count * factors[d.unit] * 1000;
      break;
    case 'at': {
      first = localTime(d.at);
      if (!Number.isFinite(first) || first <= now) return;
      frequency = { kind: 'once', at: new Date(first).toISOString() };
      break;
    }
    case 'daily':
      frequency = { kind: 'daily', time: d.time };
      break;
    case 'weekly':
      frequency = { kind: 'weekly', time: d.time, weekdays: d.days };
      break;
    default: {
      const minutes = count * (d.kind === 'hours' ? 60 : 1);
      first += minutes * 60_000;
      frequency = { kind: 'interval', minutes };
      break;
    }
  }
  if (endAt !== undefined && endAt <= first) return;
  if (['delay', 'minutes', 'hours'].includes(d.kind) && !Number.isSafeInteger(count)) return;
  const result = ruleSpecSchema.safeParse({
    title: d.title,
    instruction: d.instruction,
    frequency,
    changesOnly: d.changesOnly,
    endAt,
    maxRuns,
    stopWhen: d.stopWhen.trim() || undefined,
  });
  return result.success ? result.data : undefined;
}
