import {
  contactSessionOp,
  SessionMessageKind as M,
  SessionRequestStatus as R,
  replySessionOp,
  type SessionRequestDTO,
} from '@aw/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { callOperation } from '../../api/client.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { EXCHANGE_COPY as C } from '../../copy/continuity.ts';
import { useTextDraft } from '../../state/use-text-draft.ts';
import s from './continuity.module.css';
import { refreshContinuity, useCommandKey } from './continuity.queries.ts';
import { openWorkspaceTab } from './workspace-state.ts';

type Kind = typeof M.Supplement | typeof M.Clarify | typeof M.Answer | typeof M.Decline | 'next';
export function ExchangeCompose({ id, row }: { id: string; row: SessionRequestDTO }) {
  const client = useQueryClient(),
    token = useCommandKey();
  const owner = id === row.ownerId,
    last = row.messages.at(-1);
  const next = row.finishedAt !== null;
  const [text, write] = useTextDraft(['exchange', id, row.id, next ? 'follow' : last?.id].join(':'));
  const send = useMutation({
    mutationFn: async (kind: Kind) => {
      const value = text.trim();
      const clientKey = token.for({ id, kind, value, replyTo: last?.id });
      if (kind === 'next')
        return callOperation(contactSessionOp, {
          id,
          clientKey,
          goal: value,
          previousId: row.id,
          grantId: row.grantId,
          expected: row.expected,
        });
      if (last) await callOperation(replySessionOp, { id, kind, clientKey, replyTo: last.id, text: value });
      return null;
    },
    onSuccess: async (result) => {
      token.clear();
      write('');
      if (result) openWorkspaceTab(id, { kind: 'exchange', id: result.id });
      await refreshContinuity(client, id);
    },
  });
  if (!row.available || !last || (!owner && (next || row.status === R.Clarification))) return null;
  const label = owner ? (next ? C.again : C.add) : C.reply;
  const action = (kind: Kind, caption: string, main = false) => (
    <Button
      size="sm"
      variant={main ? 'primary' : 'secondary'}
      disabled={send.isPending || !text.trim() || text.length > 4000}
      pending={send.isPending && send.variables === kind}
      onClick={() => send.mutate(kind)}
    >
      {caption}
    </Button>
  );
  return (
    <div className={s.send}>
      <label className={s.field}>
        {label}
        <textarea className="textarea" maxLength={4000} rows={3} value={text} onChange={(e) => write(e.target.value)} />
      </label>
      {send.isError && <ErrorState error={send.error} />}
      <div className={s.actions}>
        {owner ? (
          next ? (
            action('next', C.sendAgain, true)
          ) : (
            action(M.Supplement, C.sendAdd, true)
          )
        ) : (
          <>
            {action(M.Decline, C.decline)}
            {action(M.Clarify, C.ask)}
            {action(M.Answer, C.answer, true)}
          </>
        )}
      </div>
    </div>
  );
}
