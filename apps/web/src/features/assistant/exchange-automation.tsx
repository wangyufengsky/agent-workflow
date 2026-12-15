import { AutomationAction as A, type AssistantDeliveryDTO, DispatchStatus as D, DispatchKind as K } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { COMMON_COPY, formatDateTime } from '../../copy/common.ts';
import { EXCHANGE_COPY as C, DELIVERY_LABEL, DELIVERY_STATUS, workReason } from '../../copy/continuity.ts';
import s from './continuity.module.css';
import { automationQuery, useAutomationAction } from './continuity.queries.ts';

import { startContact } from './exchange-contact.tsx';
import { openWorkspaceTab } from './workspace-state.ts';

function RelatedWork({ id, row }: { id: string; row: AssistantDeliveryDTO }) {
  const requestId =
    row.kind === K.Incoming || row.kind === K.Result || row.kind === K.Clarification ? row.subjectId : row.originId;
  if (requestId)
    return (
      <Button size="sm" variant="ghost" onClick={() => openWorkspaceTab(id, { kind: 'exchange', id: requestId })}>
        {C.relatedExchange}
      </Button>
    );
  const ruleId = row.ruleId;
  if (row.kind === K.Schedule && ruleId)
    return (
      <Button
        size="sm"
        variant="ghost"
        onClick={() => openWorkspaceTab(id, { kind: 'ruleRun', id: row.subjectId, ruleId })}
      >
        {C.relatedCheck}
      </Button>
    );
  if (row.kind === K.Delegation)
    return (
      <Button size="sm" variant="ghost" onClick={() => openWorkspaceTab(id, { kind: 'delegation', id: row.subjectId })}>
        {C.relatedDelegation}
      </Button>
    );
  return null;
}

export function AutomationControl({ id }: { id: string }) {
  const query = useQuery(automationQuery(id));
  const action = useAutomationAction();
  const [confirm, show] = useState<{ action: A; deliveryId?: number }>();
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  if (!query.data) return null;
  const { uncertain, deliveries, paused, generation } = query.data;
  const update = (kind: A, deliveryId?: number) =>
    action.mutate({ id, generation, action: kind, deliveryId }, { onSuccess: () => show(undefined) });
  const stop = confirm?.action === A.Stop;
  return (
    <div className={s.stack}>
      {uncertain && (
        <p className={s.warn} role="alert">
          {C.unknown}
        </p>
      )}
      {paused && (
        <p className={s.quiet}>
          {C.paused} · {C.pausedHelp}
        </p>
      )}
      <div className={s.wrap}>
        <Button
          size="sm"
          icon={paused ? 'play' : 'pause'}
          pending={action.isPending}
          onClick={() => update(paused ? A.Resume : A.Pause)}
        >
          {paused ? C.resume : C.pause}
        </Button>
        <Button variant="ghost" size="sm" disabled={action.isPending} onClick={() => show({ action: A.Stop })}>
          {C.stopAuto}
        </Button>
      </div>
      {action.isError && !confirm && <ErrorState error={action.error} />}
      {action.isSuccess && action.variables.id === id && action.variables.action === A.Acknowledge && (
        <div className={s.wrap}>
          <p role="status" className={s.quiet}>
            {C.ackDone}
          </p>
          <Button size="sm" onClick={(event) => startContact(id, undefined, event.currentTarget)}>
            {C.startNew}
          </Button>
        </div>
      )}
      <details className={s.fold} open={uncertain || undefined}>
        <summary>{C.receipt}</summary>
        {!deliveries.length && <p className={s.quiet}>{C.noWork}</p>}
        {deliveries.map((row) => (
          <div className={s.pick} key={row.id}>
            <div className={s.meta}>
              <strong>
                {DELIVERY_LABEL[row.kind]} · {DELIVERY_STATUS[row.status]}
              </strong>
              <time>{formatDateTime(row.updatedAt)}</time>
              <span>#{row.id}</span>
            </div>
            {row.waitReason && <p className={s.text}>{row.waitReason}</p>}
            {row.problem && <p className={s.quiet}>{workReason(row.problem)}</p>}
            {(row.status === D.Uncertain || row.problem === 'closed_by_user') && <RelatedWork id={id} row={row} />}
            {row.status === D.Uncertain && (
              <div className={s.wrap}>
                <Button size="sm" pending={action.isPending} onClick={() => update(A.Verify, row.id)}>
                  {C.check}
                </Button>
                <Button
                  size="sm"
                  disabled={action.isPending}
                  onClick={() => show({ action: A.Acknowledge, deliveryId: row.id })}
                >
                  {C.ack}
                </Button>
              </div>
            )}
          </div>
        ))}
      </details>
      {confirm && (
        <Dialog
          open
          title={stop ? C.stopAuto : C.ack}
          description={stop ? C.stopBody : C.ackBody}
          onOpenChange={() => show(undefined)}
          footer={
            <>
              <Button onClick={() => show(undefined)}>{COMMON_COPY.cancel}</Button>
              <Button
                variant="danger"
                pending={action.isPending}
                onClick={() => update(confirm.action, confirm.deliveryId)}
              >
                {stop ? C.stopAuto : C.ack}
              </Button>
            </>
          }
        >
          {action.isError && <ErrorState error={action.error} />}
        </Dialog>
      )}
    </div>
  );
}
