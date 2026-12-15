import { readSummarySourceOp, type SummaryCitation } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { Button } from '../../components/button.tsx';
import { CONTEXT_COPY } from '../../copy/context.ts';
import { SUMMARY_COPY as C } from '../../copy/summary.ts';
import styles from './context.module.css';

const size = 1600;
type Source = Pick<SummaryCitation, 'messageId' | 'partId' | 'offset'> & { quote?: string };
function SourcePage({ id, citation }: { id: string; citation: Source }) {
  const { messageId, partId, quote } = citation;
  const [offset, setOffset] = useState(Math.max(0, (citation.offset ?? 0) - 180));
  const q = useQuery({
    queryKey: ['context', 'assistant', id, 'source', messageId, partId, offset],
    queryFn: () => callOperation(readSummarySourceOp, { id, messageId, partId, offset, limit: size }),
    retry: false,
    gcTime: 0,
    staleTime: 0,
  });
  if (q.isError)
    return (
      <div role="status">
        {C.missing}{' '}
        <Button size="sm" onClick={() => void q.refetch()}>
          {C.retry}
        </Button>
      </div>
    );
  if (!q.data || q.isFetching) return <p role="status">{CONTEXT_COPY.loading}</p>;
  const { content, totalLength, nextOffset } = q.data;
  const start = quote ? content.indexOf(quote) : -1;
  return (
    <div>
      <small>{C.position(offset, totalLength)}</small>
      <pre>
        {start < 0 || !quote ? (
          content
        ) : (
          <>
            {content.slice(0, start)}
            <mark>{quote}</mark>
            {content.slice(start + quote.length)}
          </>
        )}
      </pre>
      <div className={styles.navigation}>
        {offset > 0 && (
          <Button size="sm" onClick={() => setOffset(Math.max(0, offset - size))}>
            {C.previous}
          </Button>
        )}
        {nextOffset !== null && (
          <Button size="sm" onClick={() => setOffset(nextOffset)}>
            {C.nextPage}
          </Button>
        )}
      </div>
    </div>
  );
}
export function SourceToggle({ id, citation }: { id: string; citation: Source }) {
  const [open, setOpen] = useState(false);
  const key = useId();
  return (
    <>
      <Button size="sm" variant="ghost" aria-expanded={open} aria-controls={key} onClick={() => setOpen(!open)}>
        {open ? C.hide : C.open}
      </Button>
      <div id={key}>{open && <SourcePage id={id} citation={citation} />}</div>
    </>
  );
}
export function SummarySource({ id, citation }: { id: string; citation: SummaryCitation }) {
  return (
    <li className={styles.citation}>
      <small>
        {C.kind[citation.kind]} · {citation.messageId} / {citation.partId}
      </small>
      <p>{citation.quote}</p>
      <SourceToggle id={id} citation={citation} />
    </li>
  );
}
