import { WEEKDAYS_SHOWN, weekdayLabel } from '../../copy/schedules.ts';
import { RULES_COPY as C } from '../../copy/session-rules.ts';
import s from './continuity.module.css';
import type { RuleDraft } from './rule-draft.ts';

export function RuleFields({
  draft: d,
  update,
  zone,
}: {
  draft: RuleDraft;
  update: (next: RuleDraft) => void;
  zone: string;
}) {
  const set = (changes: Partial<RuleDraft>) => update({ ...d, ...changes });
  const calendar = d.kind === 'daily' || d.kind === 'weekly';
  const once = d.kind === 'at' || d.kind === 'delay';
  return (
    <div className={s.form}>
      <label className={s.field}>
        {C.name}
        <input className="input" value={d.title} maxLength={100} onChange={(e) => set({ title: e.target.value })} />
      </label>
      <label className={s.field}>
        {C.instruction}
        <textarea
          className="textarea"
          rows={3}
          value={d.instruction}
          placeholder={C.placeholder}
          maxLength={2000}
          onChange={(e) => set({ instruction: e.target.value })}
        />
      </label>
      <div className={s.pair}>
        <label className={s.field}>
          {C.repeat}
          <select
            className="select"
            value={d.kind}
            onChange={(e) => set({ kind: e.target.value as RuleDraft['kind'] })}
          >
            {Object.entries(C.kind).map(([value, label]) => (
              <option value={value} key={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        {calendar ? (
          <label className={s.field}>
            {C.at}
            <input className="input" type="time" value={d.time} onChange={(e) => set({ time: e.target.value })} />
          </label>
        ) : d.kind === 'at' ? (
          <label className={s.field}>
            {C.at}
            <input
              className="input"
              type="datetime-local"
              step={1}
              value={d.at}
              onChange={(e) => set({ at: e.target.value })}
            />
          </label>
        ) : (
          <label className={s.field}>
            {C.amount}
            <input
              className="input"
              type="number"
              min={1}
              step={1}
              value={d.count}
              onChange={(e) => set({ count: e.target.value })}
            />
          </label>
        )}
        {d.kind === 'delay' && (
          <label className={s.field}>
            {C.unitLabel}
            <select
              className="select"
              value={d.unit}
              onChange={(e) => set({ unit: e.target.value as RuleDraft['unit'] })}
            >
              {Object.entries(C.unit).map(([value, unit]) => (
                <option key={value} value={value}>
                  {unit}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      {d.kind === 'weekly' && (
        <div className={s.wrap}>
          {WEEKDAYS_SHOWN.map((day) => (
            <label key={day}>
              <input
                type="checkbox"
                checked={d.days.includes(day)}
                onChange={(e) => set({ days: e.target.checked ? [...d.days, day] : d.days.filter((v) => v !== day) })}
              />
              {weekdayLabel(day)}
            </label>
          ))}
        </div>
      )}
      <p className={s.quiet}>
        {C.zone(zone)} · {C.offline}
      </p>
      <details className={s.fold} open={!!(d.stopWhen || d.end || d.max) || undefined}>
        <summary>{C.advanced}</summary>
        <div className={s.stack}>
          <div className={s.pair}>
            <label className={s.field}>
              {C.until}
              <input
                className="input"
                type="datetime-local"
                step={1}
                value={d.end}
                onChange={(e) => set({ end: e.target.value })}
              />
            </label>
            {!once && (
              <label className={s.field}>
                {C.limit}
                <input
                  className="input"
                  type="number"
                  placeholder={C.unlimited}
                  min={1}
                  max={100000}
                  value={d.max}
                  onChange={(e) => set({ max: e.target.value })}
                />
              </label>
            )}
          </div>
          <label className={s.check}>
            <input type="checkbox" checked={d.changesOnly} onChange={(e) => set({ changesOnly: e.target.checked })} />
            {C.notify}
          </label>
          <label className={s.field}>
            {C.stopWhen}
            <textarea
              className="textarea"
              rows={2}
              placeholder={C.conditionHint}
              maxLength={2000}
              value={d.stopWhen}
              onChange={(e) => set({ stopWhen: e.target.value })}
            />
          </label>
          <p className={s.quiet}>{C.ends}</p>
        </div>
      </details>
      {!once && !d.max && !d.end && !d.stopWhen.trim() && <p className={s.quiet}>{C.continuous}</p>}
    </div>
  );
}
