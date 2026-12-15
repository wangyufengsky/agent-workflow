import { useInfiniteQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { EXCHANGE_COPY as C } from '../../copy/continuity.ts';
import s from './continuity.module.css';
import { sessionsQuery } from './continuity.queries.ts';
import { ContactAccess } from './exchange-access.tsx';
import { AutomationControl } from './exchange-automation.tsx';
import { ExchangeRows } from './exchange-rows.tsx';
import { ExchangeWait, WaitForm } from './exchange-wait.tsx';
export function ExchangeList({ id }: { id: string }) {
  const query = useInfiniteQuery(sessionsQuery(id)),
    [wait, show] = useState(false);
  const rows = query.data?.pages.flatMap((p) => p.items) ?? [];
  const mine = rows.filter((row) => row.ownerId === id);
  const other = rows.filter((row) => row.targetId === id);
  const active = mine.filter((r) => r.finishedAt === null && r.available);
  return (
    <div className={s.group}>
      <ExchangeWait id={id} showLast />
      {query.isError && <ErrorState error={query.error} onRetry={() => void query.refetch()} />}
      {[
        { title: C.toMe, items: other },
        { title: C.fromMe, items: mine },
      ].map(
        ({ title, items }) =>
          !!items.length && (
            <section aria-label={title} key={title} className={s.group}>
              <h3>
                {title} · {items.length}
              </h3>
              <ExchangeRows id={id} rows={items} />
            </section>
          ),
      )}
      <div className={s.wrap}>
        {!!active.length && !query.data?.pages[0]?.wait && (
          <Button icon="clock" size="sm" onClick={() => show(true)}>
            {C.wait}
          </Button>
        )}
        {query.hasNextPage && (
          <Button pending={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()} size="sm">
            {C.load}
          </Button>
        )}
      </div>
      <ContactAccess id={id} />
      <AutomationControl id={id} />
      {wait && <WaitForm id={id} rows={active} close={() => show(false)} />}
    </div>
  );
}
