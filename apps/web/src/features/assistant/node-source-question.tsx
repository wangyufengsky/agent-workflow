import { type AssistantSource, InboxKind, InboxStatus } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { ErrorState } from '../../components/error-state.tsx';
import { SOURCE_COPY as C } from '../../copy/source-handoff.ts';
import { InboxCard } from '../inbox/inbox-card.tsx';
import { questionSourceQuery } from './source-bar.tsx';
import { SourceEntry } from './source-entry.tsx';
import { useSourceAnchor } from './source-location.ts';
export function NodeSourceQuestion({ source }: { source: Extract<AssistantSource, { kind: 'question' }> }) {
  const query = useQuery(questionSourceQuery(source));
  const id = 'source-question-' + source.questionId,
    anchor = useSourceAnchor(id);
  if (query.isError) return <ErrorState error={query.error} />;
  const item = query.data?.question;
  if (item?.kind !== InboxKind.Question) return null;
  return (
    <section id={id} ref={anchor} tabIndex={-1} aria-label={C.question}>
      {item.status === InboxStatus.Open ? (
        <InboxCard item={item} showTask={false} />
      ) : (
        <div className="card">
          <strong>{'question' in item.payload ? item.payload.question : item.title}</strong>
          <p>{item.response && ('answer' in item.response ? item.response.answer : item.response.value)}</p>
          <SourceEntry source={source} />
        </div>
      )}
    </section>
  );
}
