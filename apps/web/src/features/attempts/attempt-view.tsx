import { AttemptStatus } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { ATTEMPT_KIND_LABEL, ATTEMPT_COPY as C, STREAM_COPY } from '../../copy/attempts.ts';
import { CONTEXT_COPY } from '../../copy/context.ts';
import { ContextDrawer } from '../context/context-drawer.tsx';
import { ConversationStream } from '../stream/conversation-stream.tsx';
import { attemptQuery, useAbortAttempt } from './attempt.queries.ts';

/**
 * One attempt in the detailed view (14 §3.4, 25 §3): its conversation stream with the model, usage and nudges in the
 * header, and an abort button while it runs.
 */
export function AttemptView({
  attemptId,
  title,
  canAbort = true,
  foldOnEnd = false,
}: {
  attemptId: string;
  title?: string;
  canAbort?: boolean;
  foldOnEnd?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const attempt = useQuery(attemptQuery(attemptId)).data;
  const abort = useAbortAttempt();
  if (attempt === undefined) return <ConversationStream attemptId={attemptId} title="" detailed size="page" />;
  const tokens =
    attempt.tokensInput === null || attempt.tokensOutput === null
      ? null
      : C.tokenUsage(attempt.tokensInput, attempt.tokensOutput);
  return (
    <div className="col">
      <details className="hint">
        <summary>{C.toolScope}</summary>
        <div>
          {ATTEMPT_KIND_LABEL[attempt.kind]} · {attempt.model ?? C.defaultModel}
        </div>
        <code>{attempt.directory}</code>
        <p>{C.nodeScope}</p>
      </details>
      <ConversationStream
        key={attempt.id}
        attemptId={attempt.id}
        title={title ?? STREAM_COPY.attemptTitle(attempt.kind, attempt.seq)}
        meta={STREAM_COPY.detailed(attempt.model ?? C.defaultModel, tokens, attempt.nudges)}
        actions={
          <>
            <Button size="sm" onClick={() => setOpen(true)}>
              {CONTEXT_COPY.attempt}
            </Button>
            {canAbort && attempt.status === AttemptStatus.Running && (
              <Button size="sm" variant="danger" pending={abort.isPending} onClick={() => abort.mutate(attempt.id)}>
                {C.abort}
              </Button>
            )}
          </>
        }
        detailed
        size="page"
        foldOnEnd={foldOnEnd}
      />
      <ContextDrawer source="attempt" id={attemptId} open={open} onOpenChange={setOpen} />
      {abort.isError && <ErrorState error={abort.error} />}
    </div>
  );
}
