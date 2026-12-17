import {
  type CheckTarget,
  checkCondition,
  type LocalCheck,
  localCheckSchema,
  offsetAt,
  previewCheck,
  type RuleFrequency,
  type RuleSpec,
  ruleFrequencySchema,
  ruleSpecSchema,
  zonedInstant,
} from '@aw/shared';
import type { RULES_COPY } from '../../copy/session-rules.ts';

type Kind = keyof typeof RULES_COPY.kind;
type Unit = keyof typeof RULES_COPY.unit;
const factors = { seconds: 1, minutes: 60, hours: 3600, days: 86400 };
const currentZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
export function localDate(ms: number, zone = currentZone()) {
  return new Date(ms + offsetAt(ms, zone)).toISOString().slice(0, 19);
}
export function localTime(value: string, zone: string) {
  const local = value.length === 16 ? value + ':00' : value;
  const naive = Date.parse(local + 'Z');
  if (!Number.isFinite(naive) || new Date(naive).toISOString().slice(0, 19) !== local) return NaN;
  const date = local.slice(0, 10);
  const minutes = Number(local.slice(11, 13)) * 60 + Number(local.slice(14, 16));
  const timestamp = zonedInstant(date, minutes, zone) + Number(local.slice(-2)) * 1000;
  return localDate(timestamp, zone) === local ? timestamp : NaN;
}
export type CheckDraft = {
  targetKind: 'none' | CheckTarget['kind'] | LocalCheck;
  targetId: string;
  targetAddress: string;
};
export function checkDraft(target?: CheckTarget, local?: LocalCheck): CheckDraft {
  return {
    targetKind: target?.kind ?? local ?? 'none',
    targetId: target?.id ?? '',
    targetAddress: target && 'url' in target ? target.url : '',
  };
}
export function isLocal(kind: string): kind is LocalCheck {
  return localCheckSchema.safeParse(kind).success;
}
export function targetValue(d: CheckDraft) {
  if (d.targetKind === 'none' || isLocal(d.targetKind)) return;
  return { kind: d.targetKind, id: d.targetId, ...(d.targetKind !== 'task' && { url: d.targetAddress.trim() }) };
}
export function ruleDraft(spec?: RuleSpec, zone = currentZone()) {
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
    ...checkDraft(spec?.check, spec?.local),
    title: spec?.title ?? '',
    instruction: spec?.instruction ?? '',
    kind: kind as Kind,
    unit: (once ? 'seconds' : 'minutes') as Unit,
    count: String(count),
    time: f && 'time' in f ? f.time : '09:00',
    days: f?.kind === 'weekly' ? f.weekdays : [1],
    at: once && f.at ? localDate(Date.parse(f.at), zone) : '',
    end: spec?.endAt ? localDate(spec.endAt, zone) : '',
    max: String(spec?.maxRuns ?? ''),
    stopWhen: spec?.stopWhen ?? '',
    changesOnly: spec?.changesOnly ?? true,
  };
}
export type RuleDraft = ReturnType<typeof ruleDraft>;
export function previewDraft(d: RuleDraft, now: number, zone = currentZone()) {
  const count = Number(d.count),
    endAt = d.end ? localTime(d.end, zone) : undefined,
    maxRuns = d.kind !== 'delay' && d.kind !== 'at' && d.max ? Number(d.max) : undefined;
  let frequency: RuleFrequency;

  switch (d.kind) {
    case 'delay':
      frequency = { kind: 'once', delaySeconds: count * factors[d.unit] };

      break;
    case 'at': {
      const first = localTime(d.at, zone);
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

      frequency = { kind: 'interval', minutes };
      break;
    }
  }

  if (['delay', 'minutes', 'hours'].includes(d.kind) && !Number.isSafeInteger(count)) return;
  const valid = ruleFrequencySchema.safeParse(frequency);
  if (!valid.success) return;
  const plan = previewCheck(valid.data, now, zone, endAt);
  const result = ruleSpecSchema.safeParse({
    check: targetValue(d),
    local: isLocal(d.targetKind) ? d.targetKind : undefined,
    title: d.title,
    instruction: d.instruction,
    frequency,
    changesOnly: d.changesOnly,
    endAt,
    maxRuns,
    stopWhen: d.stopWhen.trim() || undefined,
  });
  const validCondition = d.targetKind === 'none' || checkCondition(d.targetKind, d.stopWhen) !== 'unsupported';
  return {
    ...plan,
    validCondition,
    spec: result.success && !plan.conflict && validCondition ? result.data : undefined,
  };
}
export function toRule(d: RuleDraft, now: number, zone = currentZone()) {
  return previewDraft(d, now, zone)?.spec;
}
