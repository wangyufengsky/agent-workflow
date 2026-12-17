import { SessionScheduleKind as Kind, type SessionScheduleDTO, updateSessionScheduleOp } from '@aw/shared';
import { type FormEvent, useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { COMMON_COPY } from '../../copy/common.ts';
import { TIMER_COPY as C, TIMER_KIND, TIMER_SPEC } from '../../copy/session-timers.ts';
import { useTimerMutation } from './session-timers.queries.ts';

function localTime(spec: string) {
  const date = new Date(/^\d+$/.test(spec) ? Number(spec) : Date.parse(spec));
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, -1);
}

function Frequency({ item, kind, select }: { item: SessionScheduleDTO; kind: Kind; select: (value: Kind) => void }) {
  const once = kind === Kind.Once;
  const minutes = kind === Kind.Interval;
  const initial = item.kind === kind ? (once ? localTime(item.spec) : item.spec) : '';
  return (
    <>
      <fieldset className="seg" aria-label={C.kind}>
        {Object.values(Kind).map((k) => (
          <button type="button" key={k} aria-pressed={kind === k} onClick={() => select(k)}>
            {TIMER_KIND[k]}
          </button>
        ))}
      </fieldset>
      <label className="field">
        <span className="label">{TIMER_SPEC[kind]}</span>
        <input
          className="input"
          name="spec"
          key={kind}
          defaultValue={initial}
          required
          type={once ? 'datetime-local' : minutes ? 'number' : 'text'}
          min={minutes ? 1 : undefined}
          step={once ? 'any' : undefined}
          placeholder={kind === Kind.Cron ? C.cron : undefined}
        />
      </label>
    </>
  );
}

export function SessionScheduleForm({ item, close }: { item: SessionScheduleDTO; close: () => void }) {
  const [kind, select] = useState(item.kind);
  const save = useTimerMutation((data: FormData) => {
    const spec = String(data.get('spec'));
    return callOperation(updateSessionScheduleOp, {
      scheduleId: item.id,
      title: String(data.get('title')),
      prompt: String(data.get('prompt')),
      kind,
      spec: kind === Kind.Once ? new Date(spec).toISOString() : spec,
      maxRuns: Number(data.get('maxRuns')) || null,
    });
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    save.mutate(new FormData(event.currentTarget), { onSuccess: close });
  };
  return (
    <form className="col" onSubmit={submit}>
      <label className="field">
        <span className="label">{C.name}</span>
        <input className="input" name="title" defaultValue={item.title} required />
      </label>
      <label className="field">
        <span className="label">{C.prompt}</span>
        <textarea className="textarea" name="prompt" defaultValue={item.prompt} required />
      </label>
      <Frequency item={item} kind={kind} select={select} />
      <label className="field">
        <span className="label">{C.maxRuns}</span>
        <input
          className="input"
          name="maxRuns"
          type="number"
          min="1"
          defaultValue={item.maxRuns ?? ''}
          placeholder={C.unlimited}
        />
      </label>
      {save.isError && <ErrorState error={save.error} />}
      <div className="row">
        <Button type="submit" variant="primary" pending={save.isPending}>
          {COMMON_COPY.save}
        </Button>
        <Button onClick={close}>{COMMON_COPY.cancel}</Button>
      </div>
    </form>
  );
}
