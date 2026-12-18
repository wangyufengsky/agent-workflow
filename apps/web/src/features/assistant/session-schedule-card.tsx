import {
  type AssistantConversationDTO,
  deleteSessionScheduleOp,
  type SessionScheduleDTO,
  SessionScheduleStatus as Status,
  updateSessionScheduleOp,
} from '@aw/shared';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { COMMON_COPY } from '../../copy/common.ts';
import { TIMER_COPY as C, sessionFrequency, TIMER_STATUS } from '../../copy/session-timers.ts';
import { originalSession } from './reading-position.ts';
import { SessionScheduleForm } from './session-schedule-form.tsx';
import styles from './session-timers.module.css';
import { useTimerMutation } from './session-timers.queries.ts';

type Props = { item: SessionScheduleDTO; owner: AssistantConversationDTO | undefined };

export function SessionScheduleCard({ item, owner }: Props) {
  const [editing, setEditing] = useState(false);
  return (
    <article className="card pad col" aria-label={item.title}>
      {owner && (
        <Link className="link ellipsis" to={ROUTES.home} search={originalSession(owner)}>
          {C.open(owner.title)}
        </Link>
      )}
      {editing ? (
        <SessionScheduleForm item={item} close={() => setEditing(false)} />
      ) : (
        <>
          <div className="row">
            <strong className="section-title grow ellipsis" title={item.title}>
              {item.title}
            </strong>
            <span className="hint">{TIMER_STATUS[item.status]}</span>
          </div>
          <p className={styles.prompt}>{item.prompt}</p>
          <span className="hint">
            {sessionFrequency(item)} · {C.runs(item)}
          </span>
          {item.nextRunAt !== null && <span className="hint">{C.next(item.nextRunAt)}</span>}
          <Actions item={item} edit={() => setEditing(true)} />
        </>
      )}
    </article>
  );
}

function Actions({ item, edit }: { item: SessionScheduleDTO; edit: () => void }) {
  const [deleting, setDeleting] = useState(false);
  const scheduleId = item.id;
  const active = item.status === Status.Active;
  const toggle = useTimerMutation(() =>
    callOperation(updateSessionScheduleOp, { scheduleId, status: active ? Status.Paused : Status.Active }),
  );
  const remove = useTimerMutation(() => callOperation(deleteSessionScheduleOp, { scheduleId }));
  return (
    <>
      <div className="row wrap">
        {item.status !== Status.Completed && (
          <>
            <Button size="sm" onClick={edit} disabled={toggle.isPending}>
              {C.edit}
            </Button>
            <Button size="sm" onClick={() => toggle.mutate(undefined)} pending={toggle.isPending}>
              {active ? C.pause : C.resume}
            </Button>
          </>
        )}
        <Button size="sm" variant="ghost" icon="trash" disabled={toggle.isPending} onClick={() => setDeleting(true)}>
          {C.remove}
        </Button>
      </div>
      {toggle.isError && <ErrorState error={toggle.error} />}
      <Dialog
        open={deleting}
        onOpenChange={setDeleting}
        title={C.confirm(item.title)}
        footer={
          <>
            <Button onClick={() => setDeleting(false)}>{COMMON_COPY.cancel}</Button>
            <Button variant="danger" onClick={() => remove.mutate(undefined)} pending={remove.isPending}>
              {C.remove}
            </Button>
          </>
        }
      >
        {remove.isError && <ErrorState error={remove.error} />}
      </Dialog>
    </>
  );
}
