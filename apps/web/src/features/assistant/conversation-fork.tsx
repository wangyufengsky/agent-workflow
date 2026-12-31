import {
  ASSISTANT_TITLE_MAX_CHARS,
  type AssistantConversationDTO,
  ErrorCode,
  forkAssistantMessageOp,
} from '@aw/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { ApiError, callOperation } from '../../api/client.ts';
import { ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { COMMON_COPY } from '../../copy/common.ts';
import { HISTORY_COPY as C } from '../../copy/history-actions.ts';
import { useUiStore } from '../../state/ui.store.ts';
import { prefillTextDraft } from '../../state/use-text-draft.ts';
import { OpencodeConnectionForm } from '../runtime/opencode-connection.tsx';
import { updateConversation } from './assistant.queries.ts';
import styles from './history-actions.module.css';

export function Fork({
  conversation: c,
  seq,
  close,
  recovery,
}: {
  conversation: AssistantConversationDTO;
  seq: number;
  close(): void;
  recovery?: { draft: string };
}) {
  const [title, setTitle] = useState(() =>
    (recovery ? C.recoverTitle : C.branchTitle)(c.title).slice(0, ASSISTANT_TITLE_MAX_CHARS),
  );
  const [isolate, setIsolate] = useState(false);
  const [ref, setRef] = useState(c.workspace?.baseSha ?? '');
  const navigate = useNavigate();
  const qc = useQueryClient();
  const fork = useMutation({
    mutationFn: () =>
      callOperation(forkAssistantMessageOp, {
        id: c.id,
        seq,
        title,
        ...(isolate && { isolatedRef: ref }),
        ...(recovery && { fromHistory: true }),
      }),
    async onSuccess(child) {
      await updateConversation(qc, child);
      if (recovery) {
        prefillTextDraft(`assistant:${child.id}`, recovery.draft);
        useUiStore.getState().setAssistantOpen(false);
      }
      close();
      await navigate({ to: ROUTES.home, search: { conversation: child.id } });
    },
  });
  return (
    <Dialog
      open
      onOpenChange={close}
      title={recovery ? C.recover : C.fork}
      description={recovery ? C.recoverNotice : C.notice}
      footer={
        <>
          <Button onClick={close} disabled={fork.isPending}>
            {COMMON_COPY.cancel}
          </Button>
          <Button
            variant="primary"
            disabled={!title.trim() || (isolate && !ref.trim())}
            pending={fork.isPending}
            onClick={() => fork.mutate()}
          >
            {C.create}
          </Button>
        </>
      }
    >
      <label>
        {C.name}
        <input
          className="input"
          maxLength={ASSISTANT_TITLE_MAX_CHARS}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />
      </label>
      {c.workspace && !recovery && (
        <>
          <p className="hint">{C.shared}</p>
          <code className={styles.file}>{c.workspace.directory}</code>
          <label className={styles.row}>
            <input type="checkbox" checked={isolate} onChange={(e) => setIsolate(e.target.checked)} />
            {C.isolated}
          </label>
          {isolate && (
            <label>
              {C.ref}
              <input className="input" value={ref} onChange={(e) => setRef(e.target.value)} />
            </label>
          )}
        </>
      )}
      {c.workspace && recovery && <p className="hint">{C.recoverWorkspace}</p>}
      {fork.isError && <ErrorState error={fork.error} />}
    </Dialog>
  );
}

export function SendError({
  error,
  conversation,
  draft = '',
}: {
  error: unknown;
  conversation: AssistantConversationDTO | undefined;
  draft?: string;
}) {
  const [action, setAction] = useState<'switch' | 'recover'>();
  const close = () => setAction(undefined);
  if (!(error instanceof ApiError) || error.code !== ErrorCode.AssistantSessionMissing)
    return <ErrorState error={error} />;
  if (!conversation || error.details?.id !== conversation.id) return null;
  const seq = error.details.seq;
  return (
    <div className="col">
      <ErrorState error={error} />
      <div className="row">
        <Button size="sm" onClick={() => setAction('switch')}>
          {C.switchService}
        </Button>
        {typeof seq === 'number' && (
          <Button size="sm" onClick={() => setAction('recover')}>
            {C.recover}
          </Button>
        )}
      </div>
      {action === 'switch' && (
        <Dialog
          open
          onOpenChange={close}
          title={C.switchService}
          description={C.switchHint}
          footer={<Button onClick={close}>{COMMON_COPY.close}</Button>}
        >
          <OpencodeConnectionForm />
        </Dialog>
      )}
      {action === 'recover' && typeof seq === 'number' && (
        <Fork seq={seq} conversation={conversation} close={close} recovery={{ draft }} />
      )}
    </div>
  );
}
