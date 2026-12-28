import { type ConditionWaitDTO, ConditionWaitStatus as Status, updateConditionWaitOp } from '@aw/shared';
import { Link } from '@tanstack/react-router';
import { callOperation } from '../../api/client.ts';
import { ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { CONDITION_COPY as C, TIMER_COPY as T } from '../../copy/session-timers.ts';
import { QuoteButton } from './conversation-references.tsx';
import { locateMessage } from './reading-position.ts';
import styles from './session-timers.module.css';
import { useTimerMutation } from './session-timers.queries.ts';

export function ConditionWaitCard({
  item,
  drawer = false,
  onVisit,
}: {
  item: ConditionWaitDTO;
  drawer?: boolean;
  onVisit?: (() => void) | undefined;
}) {
  const { id, conversationId, status, reason, request } = item;
  const { delivery, regression, target, until } = request;
  const change = useTimerMutation((action: 'pause' | 'resume' | 'cancel') =>
    callOperation(updateConditionWaitOp, { waitId: id, action }),
  );
  const active = status === Status.Pending,
    open = active || status === Status.Paused;
  const progress = (met: boolean) =>
    open || status === Status.Woken ? <span className="hint">{met ? C.passed : C.waiting}</span> : null;
  return (
    <article className="card pad col" aria-label={C.title}>
      <div className="row wrap">
        <strong className="section-title grow">{C.title}</strong>
        <span className="hint" role="status">
          {item.queued ? C.queued : C.status[status]}
        </span>
        {!drawer && (
          <QuoteButton
            citation={{
              kind: 'card',
              text: [C.title, item.queued ? C.queued : C.status[status], request.instruction].join('\n'),
            }}
          />
        )}
      </div>
      <p className={styles.prompt}>{request.instruction}</p>
      {delivery && (
        <div className="row wrap">
          <Link className="link" to={ROUTES.task} params={{ taskId: delivery.taskId }} search={{ view: 'result' }}>
            {C.mode[delivery.mode ?? 'delivered']} · {item.deliveryKey ?? delivery.taskId.slice(0, 8)}
          </Link>
          {progress(item.deliveryMet)}
        </div>
      )}
      {regression && (
        <div className="row wrap">
          <Link
            className="link"
            to={ROUTES.task}
            params={{ taskId: regression.taskId }}
            search={{ view: 'result', testRun: regression.runId, testReport: regression.reportVersion }}
          >
            {C.scope(regression.cases?.length)} · {C.run(regression.runId, regression.reportVersion)}
          </Link>
          {progress(item.regressionMet)}
        </div>
      )}
      {target && (
        <Link
          className="link ellipsis"
          to={ROUTES.pptDeck}
          params={{ deckId: target.deckId }}
          search={{ slide: target.slideId }}
        >
          {C.page} · {item.slideTitle ?? target.slideId.slice(0, 8)}
        </Link>
      )}
      {until && <span className="hint">{C.deadline(until)}</span>}
      {reason && <p className="hint">{C.reasons[reason]}</p>}
      {status === Status.Woken && <p className="hint">{C.sent}</p>}
      {(open || drawer) && (
        <div className="row wrap">
          {open && (
            <>
              <Button size="sm" disabled={change.isPending} onClick={() => change.mutate(active ? 'pause' : 'resume')}>
                {active ? T.pause : T.resume}
              </Button>
              <Button size="sm" variant="ghost" disabled={change.isPending} onClick={() => change.mutate('cancel')}>
                {T.cancel}
              </Button>
            </>
          )}
          {drawer && (
            <Link
              className="link"
              to={ROUTES.home}
              search={{ conversation: conversationId, original: true }}
              onClick={() => {
                onVisit?.();
                locateMessage(conversationId, String(item.sourceSeq));
              }}
            >
              {C.original}
            </Link>
          )}
        </div>
      )}
      {change.isError && <ErrorState error={change.error} />}
    </article>
  );
}
