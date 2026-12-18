import { cancelSessionWaitOp } from '@aw/shared';
import { callOperation } from '../../api/client.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { formatCompactDateTime } from '../../copy/common.ts';
import { TIMER_COPY as C } from '../../copy/session-timers.ts';
import styles from './session-timers.module.css';
import { useSessionTimers, useTimerMutation } from './session-timers.queries.ts';

export function WaitBar({ id }: { id: string }) {
  const wait = useSessionTimers(id).data?.waits[0];
  const cancel = useTimerMutation((waitId: string) => callOperation(cancelSessionWaitOp, { waitId }));
  if (!wait) return null;
  return (
    <>
      <div className={styles.wait} role="status">
        <Icon name="clock" />
        <span className="grow ellipsis" title={wait.reason}>
          {wait.reason}
        </span>
        <time dateTime={new Date(wait.wakeAt).toISOString()} title={C.wake(wait.wakeAt)}>
          <span className={styles.full}>{C.wake(wait.wakeAt)}</span>
          <span className={styles.compact}>{formatCompactDateTime(wait.wakeAt)}</span>
        </time>
        <Button variant="ghost" size="sm" pending={cancel.isPending} onClick={() => cancel.mutate(wait.id)}>
          {C.cancel}
        </Button>
      </div>
      {cancel.isError && <ErrorState error={cancel.error} />}
    </>
  );
}
