import { SessionScheduleStatus } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '../../components/button.tsx';
import { Drawer } from '../../components/drawer.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { COMMON_COPY } from '../../copy/common.ts';
import { TIMER_COPY as C } from '../../copy/session-timers.ts';
import { conversationsQuery } from './assistant.queries.ts';
import { SessionScheduleCard } from './session-schedule-card.tsx';
import styles from './session-timers.module.css';
import { useSessionTimers } from './session-timers.queries.ts';

export function SessionTimerButton({ id, compact }: { id: string; compact?: boolean }) {
  const [open, setOpen] = useState(false);
  const { data } = useSessionTimers(id);
  const count = data?.schedules.filter((s) => s.status === SessionScheduleStatus.Active).length;
  return (
    <>
      <Button
        variant="ghost"
        icon="clock"
        size="sm"
        title={C.title}
        aria-label={count ? `${C.title} ${count}` : C.title}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        {!compact && <span className={styles.label}>{C.title}</span>}
        {count || null}
      </Button>
      <Drawer open={open} onOpenChange={setOpen} title={C.title}>
        <SessionSchedules id={id} />
      </Drawer>
    </>
  );
}

export function SessionSchedules({ id }: { id?: string }) {
  const timers = useSessionTimers(id);
  const chats = useQuery({ ...conversationsQuery, enabled: !id });
  if (timers.isPending) return <p className="hint">{COMMON_COPY.loading}</p>;
  if (timers.isError) return <ErrorState error={timers.error} onRetry={() => void timers.refetch()} />;
  if (!timers.data.schedules.length) return <p className="hint">{C.empty}</p>;
  const owners = !id && chats.data ? new Map(chats.data.map((c) => [c.id, c])) : undefined;
  return (
    <div className={id ? 'col' : 'grid-2'}>
      {!id && chats.isError && <ErrorState error={chats.error} onRetry={() => void chats.refetch()} />}
      {timers.data.schedules.map((item) => (
        <SessionScheduleCard key={item.id} item={item} owner={owners?.get(item.conversationId)} />
      ))}
    </div>
  );
}
