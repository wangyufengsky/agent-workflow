import type { SessionLink } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { COMMON_COPY } from '../../copy/common.ts';
import { EXCHANGE_COPY as C } from '../../copy/continuity.ts';
import s from './continuity.module.css';
import { sourceQuery } from './continuity.queries.ts';

export function ExchangeSource({ link, close }: { link: SessionLink; close: () => void }) {
  const query = useQuery(sourceQuery(link));
  return (
    <Dialog
      scrollBody
      open
      title={C.sourcePreview}
      onOpenChange={close}
      footer={<Button onClick={close}>{COMMON_COPY.close}</Button>}
    >
      {query.isError ? (
        <ErrorState error={query.error} onRetry={() => void query.refetch()} />
      ) : query.isPending ? (
        <p>{COMMON_COPY.loading}</p>
      ) : (
        <div className={s.stack}>
          <p className={s.quiet}>
            {link.path ?? C.messageSeq(link.seq ?? 0)} · {query.data.commit.slice(0, 10)}{' '}
            {query.data.start && query.data.end && C.lines(query.data.start, query.data.end)}
          </p>
          <pre className={s.preview}>{query.data.text}</pre>
        </div>
      )}
    </Dialog>
  );
}
