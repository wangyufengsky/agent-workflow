import {
  changeSessionWaitOp,
  type SessionRequestSummary,
  type SessionWaitDTO,
  SessionWaitStatus as Status,
  SessionWaitMode as W,
  waitForSessionOp,
} from '@aw/shared';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { COMMON_COPY, formatDateTimeSeconds } from '../../copy/common.ts';
import { EXCHANGE_COPY as C, requestState } from '../../copy/continuity.ts';
import { RULES_COPY as R } from '../../copy/session-rules.ts';
import s from './continuity.module.css';
import { refreshContinuity, sessionsQuery, useCommandKey } from './continuity.queries.ts';
import { openPanel, openWorkspaceTab } from './workspace-state.ts';

export function ExchangeWait({
  id,
  compact = false,
  showLast = false,
}: {
  id: string;
  compact?: boolean;
  showLast?: boolean;
}) {
  const query = useInfiniteQuery(sessionsQuery(id));
  const page = query.data?.pages[0];
  const wait = page?.wait ?? (showLast ? page?.lastWait : null);
  const rows = query.data?.pages.flatMap((p) => p.items) ?? [];
  const client = useQueryClient();
  const manage = useMutation({
    mutationFn: (action: 'continue' | 'cancel') =>
      callOperation(changeSessionWaitOp, { id, action, waitId: wait?.id ?? '' }),
    onSettled: () => refreshContinuity(client, id),
  });
  if (!wait) return null;
  const active = wait.status === Status.Waiting;
  const controls = active && (
    <>
      <Button
        size="sm"
        disabled={manage.isPending}
        pending={manage.isPending && manage.variables === 'continue'}
        onClick={() => manage.mutate('continue')}
      >
        {C.now}
      </Button>
      {!compact && (
        <Button size="sm" variant="ghost" disabled={manage.isPending} onClick={() => manage.mutate('cancel')}>
          {C.drop}
        </Button>
      )}
    </>
  );
  if (compact)
    return (
      <div className={s.wait}>
        <Button
          icon="clock"
          size="sm"
          variant="ghost"
          title={wait.reason}
          onClick={() => openPanel(id, wait.mode === W.Time ? 'rules' : 'collaboration')}
        >
          {C.waitSummary(wait)}
        </Button>
        {controls}
        {manage.isError && <ErrorState error={manage.error} />}
      </div>
    );
  return (
    <div className={s.note}>
      <strong>{active ? C.waitSummary(wait) : C.waitStatus[wait.status]}</strong>
      <p>{wait.reason}</p>
      <p className={s.text}>{wait.resumeInstruction}</p>
      {wait.task && (
        <>
          <p>{wait.task.used === 0 ? R.pendingCheck(wait.task.id) : R.proof(wait.task)}</p>
          <p>
            {R.taskCount(wait.task.used, wait.task.maxChecks)} · {R.until} {formatDateTimeSeconds(wait.task.expiresAt)}
          </p>
          {wait.task.costLimitUsd !== undefined && <p>{C.costLimit(wait.task.costLimitUsd)}</p>}
          {wait.task.file && <p className={s.text}>{wait.task.file}</p>}
          {active && <p className={s.quiet}>{R.offline}</p>}
        </>
      )}
      <WaitMembers rows={rows} wait={wait} />
      {active && <p>{wait.task ? C.checkHint : wait.mode === W.Time ? C.timerHint : C.continueHint}</p>}
      {manage.isError && <ErrorState error={manage.error} />}
      <div className={s.actions}>{controls}</div>
    </div>
  );
}
function WaitMembers({ rows, wait }: { rows: SessionRequestSummary[]; wait: SessionWaitDTO }) {
  return wait.members.map((member) => {
    const row = rows.find((r) => r.id === member);
    return (
      <button
        key={member}
        type="button"
        className={s.compact}
        onClick={() => openWorkspaceTab(wait.ownerId, { kind: 'exchange', id: member })}
      >
        <span>{row?.goal ?? C.details}</span>
        {row && requestState(row)}
      </button>
    );
  });
}
export function WaitForm({ id, rows, close }: { id: string; rows: SessionRequestSummary[]; close: () => void }) {
  const [mode, choose] = useState<W>(W.All),
    [members, select] = useState(rows.map((r) => r.id).slice(0, 32));
  const [at, time] = useState(''),
    [instruction, write] = useState(C.defaultResume);
  const key = useCommandKey(),
    client = useQueryClient();
  const action = useMutation({
    mutationFn: () => {
      const input = {
        id,
        mode,
        members,
        at: at ? new Date(at).toISOString() : undefined,
        reason: mode === W.Any ? C.waitAny : C.waitAll,
        resumeInstruction: instruction.trim(),
      };
      return callOperation(waitForSessionOp, { ...input, clientKey: key.for(input) });
    },
    onSuccess: () => {
      close();
      return refreshContinuity(client, id);
    },
  });
  return (
    <Dialog
      scrollBody
      open
      title={C.wait}
      onOpenChange={close}
      footer={
        <>
          <Button onClick={close}>{COMMON_COPY.cancel}</Button>
          <Button
            variant="primary"
            disabled={!members.length || !instruction.trim() || (!!at && Date.parse(at) <= Date.now())}
            pending={action.isPending}
            onClick={() => action.mutate()}
          >
            {C.setWait}
          </Button>
        </>
      }
    >
      <div className={s.form}>
        <div className={s.wrap}>
          {[W.All, W.Any].map((m) => (
            <label key={m}>
              <input type="radio" name="wait-mode" checked={m === mode} onChange={() => choose(m)} />
              {m === W.All ? C.waitAll : C.waitAny}
            </label>
          ))}
        </div>
        <div className={s.picker}>
          {rows.map((row) => (
            <div className={s.pick} key={row.id}>
              <label className={s.check}>
                <input
                  type="checkbox"
                  checked={members.includes(row.id)}
                  disabled={!members.includes(row.id) && members.length >= 32}
                  onChange={(e) =>
                    select(e.target.checked ? [...members, row.id] : members.filter((m) => m !== row.id))
                  }
                />
                {row.goal}
              </label>
            </div>
          ))}
        </div>
        <label className={s.field}>
          {C.when}
          <input className="input" type="datetime-local" value={at} onChange={(e) => time(e.target.value)} />
        </label>
        <label className={s.field}>
          {C.resumeTask}
          <textarea className="textarea" value={instruction} maxLength={2000} onChange={(e) => write(e.target.value)} />
        </label>
        {action.isError && <ErrorState error={action.error} />}
      </div>
    </Dialog>
  );
}
