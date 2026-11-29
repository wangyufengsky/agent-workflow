import {
  type AssistantConversationDTO,
  type AssistantSource,
  InboxKind,
  InboxStatus,
  readAssistantSourceOp,
} from '@aw/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ApiError, callOperation } from '../../api/client.ts';
import { queryKeys } from '../../api/query-keys.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { SOURCE_COPY as C } from '../../copy/source-handoff.ts';
import { useTextDraft } from '../../state/use-text-draft.ts';
import { useResolveInbox } from '../inbox/inbox.queries.ts';
import styles from './assistant.module.css';
import { useAssistantHistory } from './assistant.queries.ts';
import { useReturnToSource } from './source-location.ts';
import { useAsk } from './use-ask.ts';

export const questionSourceQuery = (source: Extract<AssistantSource, { kind: 'question' }>) => ({
  queryKey: [...queryKeys.inbox, 'list', 'sourceQuestion', source.questionId],
  queryFn: () => callOperation(readAssistantSourceOp, { source }),
});

function NodeReply({
  conversationId,
  source,
}: {
  conversationId: string;
  source: Extract<AssistantSource, { kind: 'question' }>;
}) {
  const { entries } = useAssistantHistory(conversationId);
  const read = useQuery(questionSourceQuery(source));
  const resolve = useResolveInbox();
  const latest = entries.findLast((e) => e.kind === 'text' && e.data.text.trim() !== '');
  const [text, setDraft] = useTextDraft(
    'node-reply:' + source.questionId,
    latest?.kind === 'text' ? latest.data.text : '',
  );
  if (read.isError) return <ErrorState error={read.error} />;
  if (read.data?.question?.kind !== InboxKind.Question) return null;
  if (resolve.isSuccess || read.data.question.status !== InboxStatus.Open) return <p className="hint">{C.reply}</p>;
  return (
    <div className="col">
      <label>
        {C.answer}
        <textarea className="input" value={text} onChange={(e) => setDraft(e.target.value)} />
      </label>
      <Button
        size="sm"
        disabled={!text.trim()}
        pending={resolve.isPending}
        onClick={() => resolve.mutate({ id: source.questionId, response: { answer: text.trim() } })}
      >
        {C.submit}
      </Button>
      {resolve.isError && <ErrorState error={resolve.error} />}
    </div>
  );
}

export function SourceBar({ conversation }: { conversation: AssistantConversationDTO }) {
  const binding = conversation.sources?.[0];
  return binding ? (
    <BoundSource
      key={JSON.stringify(binding.source)}
      conversation={conversation}
      source={binding.source}
      label={binding.label}
    />
  ) : null;
}
function BoundSource({
  conversation,
  source,
  label,
}: {
  conversation: AssistantConversationDTO;
  source: AssistantSource;
  label: string;
}) {
  const [edit, setEdit] = useState(false);
  const qc = useQueryClient();
  const go = useReturnToSource(),
    ask = useAsk();
  const back = useMutation({
    mutationFn: async () => {
      const location = await callOperation(readAssistantSourceOp, { source });
      if (source.kind === 'question') qc.setQueryData(questionSourceQuery(source).queryKey, location);
      await go(source);
    },
  });
  const missing = back.error instanceof ApiError && back.error.status === 404;
  return (
    <section className={styles.sourceBar} aria-label={C.source}>
      <div className="row wrap">
        <Button size="sm" icon="chevLeft" pending={back.isPending} disabled={missing} onClick={() => back.mutate()}>
          {missing ? C.missing : C.back(label)}
        </Button>
        {source.kind === 'question' && (
          <Button size="sm" aria-expanded={edit} onClick={() => setEdit(!edit)}>
            {edit ? C.closeEditor : C.edit}
          </Button>
        )}
      </div>
      {edit && source.kind === 'question' && <NodeReply conversationId={conversation.id} source={source} />}
      <div className="row wrap">
        {C.suggestions[source.kind].map((text) => (
          <Button
            key={text}
            size="sm"
            variant="ghost"
            disabled={conversation.busy || ask.isPending}
            onClick={() => ask.ask(text, conversation)}
          >
            {text}
          </Button>
        ))}
      </div>
      {ask.error && <ErrorState error={ask.error} />}
      {back.isError && !missing && <ErrorState error={back.error} />}
    </section>
  );
}
