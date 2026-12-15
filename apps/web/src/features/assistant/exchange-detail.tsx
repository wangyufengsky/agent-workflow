import {
  SessionRequestAction as A,
  type AssistantConversationDTO,
  changeSessionRequestOp,
  SessionRequestStatus as R,
  type SessionLink,
} from '@aw/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { COMMON_COPY, formatDateTime } from '../../copy/common.ts';
import { EXCHANGE_COPY as C, MESSAGE_LABEL, requestState, workReason } from '../../copy/continuity.ts';
import { useSettings } from '../settings/settings.queries.ts';
import { conversationsQuery } from './assistant.queries.ts';
import s from './continuity.module.css';
import { refreshContinuity, requestQuery, useCommandKey } from './continuity.queries.ts';
import { ExchangeCompose } from './exchange-compose.tsx';
import { ExchangeSource } from './exchange-source.tsx';
import { originalSession } from './reading-position.ts';
import { openPanel, openWorkspaceTab } from './workspace-state.ts';

export function ExchangeDetail({
  conversation,
  requestId,
}: {
  conversation: AssistantConversationDTO;
  requestId: string;
}) {
  const offline = useSettings()['network.offline'];
  const { id } = conversation;
  const client = useQueryClient(),
    token = useCommandKey();
  const query = useQuery(requestQuery(id, requestId)),
    chats = useQuery(conversationsQuery);
  const [link, show] = useState<SessionLink>(),
    [cancel, ask] = useState(false);
  const action = useMutation({
    mutationFn: (action: A) =>
      callOperation(changeSessionRequestOp, { id, requestId, action, clientKey: token.for({ id, requestId, action }) }),
    onSuccess: () => {
      token.clear();
      ask(false);
      return refreshContinuity(client, id);
    },
  });
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  if (!query.data) return <p className="hint">{COMMON_COPY.loading}</p>;
  const row = query.data,
    owner = id === row.ownerId;
  const other = owner ? row.targetId : row.ownerId;
  const target = chats.data?.find((c) => c.id === other);
  const title = target?.title || (owner ? row.targetTitle : row.ownerTitle) || C.untitled;
  const mayClose = row.finishedAt === null || row.budgetHeld;
  return (
    <div className={s.detail}>
      <div className={s.header}>
        <Button icon="chevLeft" size="sm" variant="ghost" onClick={() => openPanel(id, 'collaboration')}>
          {C.back}
        </Button>
        {mayClose && (
          <Button size="sm" variant="ghost" onClick={() => ask(true)}>
            {row.budgetHeld ? C.stop : C.cancel}
          </Button>
        )}
      </div>
      <h2 className={s.title}>{title}</h2>
      <div className={s.meta}>
        <strong>{requestState(row)}</strong>
        {C.origin(row.projectName, row.branch, row.commit)}
        {target && row.available && (
          <Link
            to={ROUTES.home}
            search={originalSession({ id: other })}
            onClick={() => openWorkspaceTab(other, { kind: 'exchange', id: row.id })}
          >
            {C.checkIn}
          </Link>
        )}
      </div>
      {row.uncertainConversationId === id ? (
        <Button size="sm" onClick={() => openPanel(id, 'collaboration')}>
          {C.reviewDelivery}
        </Button>
      ) : (
        row.uncertainConversationId === other &&
        target &&
        row.available && (
          <Link
            to={ROUTES.home}
            search={originalSession({ id: other })}
            onClick={() => openPanel(other, 'collaboration')}
          >
            {C.reviewDelivery}
          </Link>
        )
      )}
      {row.dirty && <p className={s.quiet}>{C.changed}</p>}
      {row.problem && <p className={s.warn}>{workReason(row.problem)}</p>}
      {row.previousId && (
        <Button
          size="sm"
          onClick={() => {
            if (row.previousId) openWorkspaceTab(id, { kind: 'exchange', id: row.previousId });
          }}
        >
          {C.earlier}
        </Button>
      )}
      <div className={s.timeline}>
        {row.messages.map((m) => (
          <div key={m.id} className={s.entry} data-mine={m.fromId === id}>
            <div className={s.meta}>
              <strong>{MESSAGE_LABEL[m.kind]}</strong>
              <time>{formatDateTime(m.createdAt)}</time>
              {m.late && <span className={s.warn}>{C.late}</span>}
            </div>
            <p className={s.text}>{m.text}</p>
            {m.unverified && (
              <p className={s.quiet}>
                {C.unverified} · {m.unverified}
              </p>
            )}
          </div>
        ))}
      </div>
      {row.status !== R.Notified && (
        <p className={s.quiet}>
          {C.expected} · {row.expected}
        </p>
      )}
      {row.status === R.Notified && (
        <p className={s.quiet}>{row.retrievedAt ? C.retrievedAt(row.retrievedAt) : C.delivered}</p>
      )}
      {!!row.returnDirectories?.length && <p className={s.quiet}>{C.directories(row.returnDirectories)}</p>}
      {row.material && (
        <details className={s.fold}>
          <summary>{C.material}</summary>
          <div className={s.preview}>{row.material}</div>
        </details>
      )}
      {!row.available ? (
        <p className={s.warn}>{C.unavailable}</p>
      ) : (
        <div className={s.wrap}>
          {row.citations?.map(({ path, start, end }) => (
            <Button
              key={[path, start, end].join('/')}
              size="sm"
              icon="file"
              onClick={() => show({ id, requestId, path, start, lines: end - start + 1 })}
            >
              {path} · {C.lines(start, end)}
            </Button>
          ))}
          {row.returnPaths.map((path) => (
            <Button key={path} size="sm" icon="file" onClick={() => show({ id, requestId, path })}>
              {path}
            </Button>
          ))}
          {row.returnHistory.map((seq) => (
            <Button key={seq} size="sm" icon="message" onClick={() => show({ id, requestId, seq })}>
              {C.messageSeq(seq)}
            </Button>
          ))}
        </div>
      )}
      <p className={s.quiet}>
        {C.usage(row.autoTurns, row.turnLimit, row.tokensInput, row.tokensOutput)}{' '}
        {row.unknownTurns > 0 && C.notMeasured(row.unknownTurns)}
      </p>
      {!offline && (
        <>
          <p className={s.quiet}>
            {C.reportedCost(row.reportedCostUsd)} {row.unknownCostTurns > 0 && C.unknownCosts(row.unknownCostTurns)}{' '}
            {row.costLimitUsd !== null && C.costLimit(row.costLimitUsd)}
          </p>
          {row.costHeld && <p className={s.warn}>{row.unknownCostTurns ? C.costMissing : C.costExceeded}</p>}
        </>
      )}
      {row.budgetHeld && (
        <Button pending={action.isPending} onClick={() => action.mutate(A.Extend)}>
          {C.extend}
        </Button>
      )}
      {action.isError && !cancel && <ErrorState error={action.error} />}
      {!conversation.archived && <ExchangeCompose id={id} row={row} />}
      {link && row.available && <ExchangeSource link={link} close={() => show(undefined)} />}
      {cancel && (
        <Dialog
          open
          title={C.cancel}
          description={C.cancelBody}
          onOpenChange={ask}
          footer={
            <>
              <Button onClick={() => ask(false)}>{C.close}</Button>
              <Button variant="danger" pending={action.isPending} onClick={() => action.mutate(A.Cancel)}>
                {C.cancel}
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
