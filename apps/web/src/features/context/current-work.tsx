import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { ErrorState } from '../../components/error-state.tsx';
import { formatDateTime } from '../../copy/common.ts';
import { DELIVERY_LABEL, requestState } from '../../copy/continuity.ts';
import { ruleSummary } from '../../copy/session-rules.ts';
import { SUMMARY_COPY as C } from '../../copy/summary.ts';
import { conversationsQuery } from '../assistant/assistant.queries.ts';
import { automationQuery, rulesQuery, sessionsQuery } from '../assistant/continuity.queries.ts';
import s from './context.module.css';

export function CurrentWork({ id }: { id: string }) {
  const chats = useQuery(conversationsQuery);
  const automatic = useQuery(automationQuery(id));
  const contacts = useInfiniteQuery(sessionsQuery(id));
  const rules = useInfiniteQuery(rulesQuery(id));
  const failed = [chats, automatic, contacts, rules].find((r) => r.isError);
  if (failed) return <ErrorState error={failed.error} onRetry={() => void failed.refetch()} />;
  const chat = chats.data?.find((c) => c.id === id);
  const page = contacts.data?.pages[0];
  const checks = rules.data?.pages[0];
  if (!chat || !page || !checks || !automatic.data) return null;
  const turn = chat.usage.latest;
  const origins = automatic.data.deliveries.filter((d) => d.turnId === turn?.id);
  const active = page.items.filter((row) => !row.finishedAt);
  const pending = chat.pendingConfirmationIds.length;
  const notes = [
    automatic.data.uncertain && C.needsReview,
    automatic.data.queued && C.queued,
    automatic.data.paused && C.onHold,
    pending > 0 && C.waitingFor(pending),
    page.wait &&
      C.waiting +
        ' · ' +
        page.wait.reason +
        ' · ' +
        (page.wait.deadlineAt ? formatDateTime(page.wait.deadlineAt) : C.noDue),
    ...active.slice(0, 3).map((r) => requestState(r) + ' · ' + r.projectName),
  ].filter(Boolean);
  return (
    <div className={s.work}>
      <dl>
        <div>
          <dt>{C.reason}</dt>
          <dd>
            {turn?.source === 'user'
              ? C.user
              : origins.length
                ? origins.map((r) => DELIVERY_LABEL[r.kind]).join('、')
                : turn
                  ? C.application
                  : C.unknown}
          </dd>
        </div>
        <div>
          <dt>{C.pendingWork}</dt>
          <dd>{notes.length ? notes.join('；') : C.noWork}</dd>
        </div>
        {!!chat.activity?.nextAt && (
          <div>
            <dt>{C.next}</dt>
            <dd>{formatDateTime(chat.activity.nextAt)}</dd>
          </div>
        )}
      </dl>
      {origins.map((row) => (
        <small key={row.id}>
          {C.source} · {DELIVERY_LABEL[row.kind]} · {row.subjectId}
        </small>
      ))}
      {!!page.items.length && (
        <details>
          <summary>
            {C.contact} · {page.total}
          </summary>
          {page.items.slice(0, 5).map((row) => (
            <p key={row.id}>
              {requestState(row)} · {row.projectName} · {row.goal}
              <br />
              <small>
                {row.id}
                {row.commit && ' · ' + row.commit.slice(0, 10)}
              </small>
            </p>
          ))}
          {page.total > 5 && <small>{C.more}</small>}
        </details>
      )}
      {!!checks.items.length && (
        <details>
          <summary>{C.scheduled}</summary>
          {checks.items.slice(0, 5).map((r) => (
            <p key={r.id}>
              {r.title} · {ruleSummary(r)}
              {r.latest && (
                <>
                  <br />
                  <small>{r.latest.id}</small>
                </>
              )}
            </p>
          ))}
          {checks.items.length > 5 && <small>{C.more}</small>}
        </details>
      )}
    </div>
  );
}
