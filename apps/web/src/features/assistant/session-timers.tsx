import { ConditionWaitStatus, SessionScheduleStatus } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Drawer } from '../../components/drawer.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { COMMON_COPY } from '../../copy/common.ts';
import { TIMER_COPY as C } from '../../copy/session-timers.ts';
import { conversationsQuery } from './assistant.queries.ts';
import { ConditionWaitCard } from './condition-wait-card.tsx';
import { SessionScheduleCard } from './session-schedule-card.tsx';
import styles from './session-timers.module.css';
import { useSessionTimers } from './session-timers.queries.ts';

export function SessionTimerButton({ id, compact, className }: { id: string; compact?: boolean; className?: string }) {
  const [open, setOpen] = useState(false);
  const { data } = useSessionTimers(id);
  const count =
    (data?.schedules.filter((s) => s.status === SessionScheduleStatus.Active).length ?? 0) +
    (data?.conditions?.filter((w) => w.status === ConditionWaitStatus.Pending).length ?? 0);
  const label = count > 0 ? `${C.title} ${count}` : C.title;
  return (
    <>
      <button
        type="button"
        className={className ? `${styles.trigger} ${className}` : styles.trigger}
        data-compact={compact ? '' : undefined}
        title={label}
        aria-label={label}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        <Icon name="clock" size="sm" />
        {compact ? <span className="sr">{C.title}</span> : <span className={styles.label}>{C.title}</span>}
        {count > 0 && (
          <span className={styles.count}>
            <span className="sr"> </span>
            {count}
          </span>
        )}
      </button>
      <Drawer open={open} onOpenChange={setOpen} title={C.title}>
        <SessionSchedules id={id} close={() => setOpen(false)} />
      </Drawer>
    </>
  );
}

export function SessionSchedules({ id, close }: { id?: string; close?: () => void }) {
  const timers = useSessionTimers(id);
  const chats = useQuery({ ...conversationsQuery, enabled: !id });
  if (timers.isPending) return <p className="hint">{COMMON_COPY.loading}</p>;
  if (timers.isError) return <ErrorState error={timers.error} onRetry={() => void timers.refetch()} />;
  if (!timers.data.schedules.length && !timers.data.conditions?.length) return <p className="hint">{C.empty}</p>;
  const owners = !id && chats.data ? new Map(chats.data.map((c) => [c.id, c])) : undefined;
  return (
    <div className={id ? 'col' : 'grid-2'}>
      {!id && chats.isError && <ErrorState error={chats.error} onRetry={() => void chats.refetch()} />}
      {timers.data.conditions?.map((item) => (
        <ConditionWaitCard item={item} key={item.id} drawer onVisit={close} />
      ))}
      {timers.data.schedules.map((item) => (
        <SessionScheduleCard key={item.id} item={item} owner={owners?.get(item.conversationId)} />
      ))}
    </div>
  );
}
