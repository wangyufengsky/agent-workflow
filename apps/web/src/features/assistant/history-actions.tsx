import {
  ASSISTANT_TITLE_MAX_CHARS,
  type AssistantConversationDTO,
  type AssistantHistoryState,
  forkAssistantMessageOp,
  getAssistantHistoryOp,
  previewAssistantHistoryOp,
  redoAssistantTurnOp,
  TranscriptEntryKind,
  undoAssistantTurnOp,
} from '@aw/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { type ReactNode, type Ref, useImperativeHandle, useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { queryKeys } from '../../api/query-keys.ts';
import { refreshServerQueries } from '../../api/refresh-server-queries.ts';
import { ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { DiffView } from '../../components/diff/diff-view.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon, type IconName } from '../../components/icon.tsx';
import { toast } from '../../components/toast.tsx';
import { COMMON_COPY } from '../../copy/common.ts';
import { HISTORY_COPY as C } from '../../copy/history-actions.ts';
import { SESSION_COPY as S } from '../../copy/sessions.ts';
import { useTextDraft } from '../../state/use-text-draft.ts';
import { conversationsQuery, updateConversation, useAssistantHistory } from './assistant.queries.ts';
import styles from './history-actions.module.css';
import { locateMessage, originalSession } from './reading-position.ts';
import { StartCollaboration } from './session-start.tsx';

type Props = { conversation: AssistantConversationDTO };
type MessageProps = Props & { seq: number };
type Action = 'undo' | 'redo' | 'fork';
type Close = { close(): void };

const key = (id: string) => ['assistant-edits', id];
export const useEdits = (id: string) =>
  useQuery({ queryKey: key(id), queryFn: () => callOperation(getAssistantHistoryOp, { id }), staleTime: Infinity });

function Fork({ conversation: c, seq, close }: MessageProps & Close) {
  const [title, setTitle] = useState(() => C.branchTitle(c.title).slice(0, ASSISTANT_TITLE_MAX_CHARS));
  const [isolate, setIsolate] = useState(false);
  const [ref, setRef] = useState(c.workspace?.baseSha ?? '');
  const navigate = useNavigate();
  const qc = useQueryClient();
  const fork = useMutation({
    mutationFn: () =>
      callOperation(forkAssistantMessageOp, { id: c.id, seq, title, ...(isolate && { isolatedRef: ref }) }),
    async onSuccess(child) {
      await updateConversation(qc, child);
      close();
      await navigate({ to: ROUTES.home, search: { conversation: child.id } });
    },
  });
  return (
    <Dialog
      open
      onOpenChange={close}
      title={C.fork}
      description={C.notice}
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
      {c.workspace && (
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
      {fork.isError && <ErrorState error={fork.error} />}
    </Dialog>
  );
}

export function Preview({ conversation: c, turnId, redo, close }: Props & Close & { turnId: number; redo: boolean }) {
  const id = c.id;
  const qc = useQueryClient();
  const [draft, setDraft] = useTextDraft(`assistant:${id}`);
  const preview = useQuery({
    queryKey: ['edit-preview', id, turnId, redo],
    queryFn: () => callOperation(previewAssistantHistoryOp, { id, turnId, redo }),
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  const apply = useMutation({
    mutationFn: (revision: string) =>
      callOperation(redo ? redoAssistantTurnOp : undoAssistantTurnOp, { id, turnId, revision }),
    onSuccess(state) {
      qc.setQueryData(key(id), state);
      const prompt = preview.data?.prompt;
      if (prompt) {
        if (!redo) setDraft(draft ? `${draft}\n${prompt}` : prompt);
        else if (draft === prompt) setDraft('');
      }
      close();
    },
    onError: () => preview.refetch(),
    onSettled: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: key(id) }),
        qc.invalidateQueries({ queryKey: ['workspace', id] }),
        qc.invalidateQueries({ queryKey: ['context', 'assistant', id] }),
        refreshServerQueries(qc, queryKeys.assistantTodos(id)),
      ]),
  });
  const title = redo ? C.redo : C.undo;
  const { data } = preview;
  return (
    <Dialog
      open
      title={title}
      onOpenChange={close}
      description={C.detail}
      footer={
        <>
          <Button disabled={apply.isPending} onClick={close}>
            {COMMON_COPY.cancel}
          </Button>
          {data && data.conflicts.length > 0 ? (
            <Button pending={preview.isFetching} onClick={() => void preview.refetch()}>
              {C.refresh}
            </Button>
          ) : (
            <Button
              variant="primary"
              disabled={!data || preview.isFetching}
              pending={apply.isPending}
              onClick={() => data && apply.mutate(data.revision)}
            >
              {title}
            </Button>
          )}
        </>
      }
    >
      {preview.isPending && <p>{C.loading}</p>}
      {preview.isError && <ErrorState error={preview.error} />}
      {data && (
        <>
          <strong>{C.count(data.count)}</strong>
          <div className={styles.prompt}>{data.prompt}</div>
          {data.conflicts.length > 0 && (
            <section role="alert">
              {C.conflict}
              <ul>
                {data.conflicts.map((path) => (
                  <li className={styles.file} key={path}>
                    {path}
                  </li>
                ))}
              </ul>
            </section>
          )}
          {data.files.map((file) => (
            <details open className={styles.file} key={file.path}>
              <summary>{file.path}</summary>
              <DiffView file={file} mode="unified" />
            </details>
          ))}
          {!redo && <p className="hint">{C.newMessage}</p>}
        </>
      )}
      {apply.isError && <ErrorState error={apply.error} />}
    </Dialog>
  );
}

function undone(data: AssistantHistoryState | undefined, seq: number) {
  return data?.undone.some((range) => range.from <= seq && range.to >= seq);
}

export function UndoneMessage({ conversation: c, seq, children }: MessageProps & { children: ReactNode }) {
  const { data } = useEdits(c.id);
  return undone(data, seq) ? (
    <details className={styles.undone}>
      <summary>{C.undone}</summary>
      {children}
    </details>
  ) : (
    children
  );
}

function MessageAction({
  icon,
  label,
  disabled,
  onClick,
}: {
  icon: IconName;
  label: string;
  disabled?: boolean;
  onClick(): void;
}) {
  return (
    <button type="button" className={styles.action} aria-label={label} disabled={disabled} onClick={onClick}>
      <Icon name={icon} />
      <span role="tooltip">{label}</span>
    </button>
  );
}

export function MessageActions({
  conversation: c,
  seq,
  text,
  reply,
  latest,
}: MessageProps & { text: string; reply?: boolean; latest?: boolean }) {
  const [start, show] = useState(false);
  const copy = useMutation({ mutationFn: () => navigator.clipboard.writeText(text), onSuccess: () => toast(S.copied) });
  const [action, setAction] = useState<Action | null>(null);
  const { data } = useEdits(c.id);
  const turn = data?.turns.find((t) => t.startSeq === seq);
  const close = () => setAction(null);
  if (undone(data, seq)) return null;
  return (
    <div className={styles.actions} data-source-seq={seq} data-latest={latest || undefined} tabIndex={-1}>
      <MessageAction icon="copy" label={S.copy} onClick={() => copy.mutate()} />
      {copy.isError && <ErrorState error={copy.error} />}
      {reply && <MessageAction icon="users" label={S.collaborate} onClick={() => show(true)} />}
      {start && (
        <StartCollaboration seq={seq} text={text} conversation={c} projectId={c.projectId} close={() => show(false)} />
      )}
      <MessageAction icon="branch" label={C.fork} disabled={c.busy} onClick={() => setAction('fork')} />
      {turn && data?.turns.some((t) => t.turnId >= turn.turnId && t.changed) && (
        <MessageAction icon="undo" label={C.fromHere} disabled={c.busy} onClick={() => setAction('undo')} />
      )}
      {action === 'fork' && <Fork conversation={c} seq={seq} close={close} />}
      {turn && action === 'undo' && <Preview conversation={c} turnId={turn.turnId} redo={false} close={close} />}
    </div>
  );
}

function ForkLatest({ conversation: c, close }: Props & Close) {
  const { entries, pages } = useAssistantHistory(c.id);
  const { data } = useEdits(c.id);
  const last = entries.findLast(
    (e) => (e.kind === TranscriptEntryKind.UserMessage || e.kind === TranscriptEntryKind.Text) && !undone(data, e.seq),
  );
  return last ? (
    <Fork conversation={c} seq={last.seq} close={close} />
  ) : (
    <Dialog open onOpenChange={close} title={C.latest}>
      {pages.isError ? <ErrorState error={pages.error} /> : pages.isPending ? C.loading : C.noMessage}
    </Dialog>
  );
}

export function HistoryActions({ conversation: c, ref }: Props & { ref?: Ref<{ run(action: Action): void }> }) {
  const query = useEdits(c.id);
  const client = useQueryClient();
  const { data } = query;
  const [action, setAction] = useState<Action | null>(null);
  const close = () => setAction(null);
  useImperativeHandle(ref, () => ({ run: setAction }), []);
  const navigate = useNavigate();
  const last = data?.turns.findLast((t) => t.changed);
  const resume = data?.interrupted;
  const parent = data?.parent;
  const redo = action === 'redo';
  const turnId = resume?.turnId ?? (redo ? data?.redoTurn : last?.turnId);
  return (
    <>
      {query.isError && <ErrorState error={query.error} />}
      {parent &&
        (parent.available ? (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              locateMessage(parent.parentId, String(parent.cutoffSeq));
              const source = client
                .getQueryData(conversationsQuery.queryKey)
                ?.find((chat) => chat.id === parent.parentId);
              void navigate({
                to: ROUTES.home,
                search: source ? originalSession(source) : { conversation: parent.parentId, original: true },
              });
            }}
          >
            {C.parent}
          </Button>
        ) : (
          <span className="hint">{C.deleted}</span>
        ))}
      {resume ? (
        <Button size="sm" title={C.resume(resume.path)} onClick={() => setAction(resume.direction)}>
          {C.continue}
        </Button>
      ) : (
        <>
          {last && !c.busy && (
            <Button size="sm" variant="ghost" onClick={() => setAction('undo')}>
              {C.undo}
            </Button>
          )}
          {data?.redoTurn && (
            <Button size="sm" variant="ghost" disabled={c.busy} title={C.newMessage} onClick={() => setAction('redo')}>
              {C.redo}
            </Button>
          )}
        </>
      )}
      {action === 'fork' ? (
        <ForkLatest conversation={c} close={close} />
      ) : (
        action &&
        (turnId ? (
          <Preview conversation={c} turnId={turnId} redo={redo} close={close} />
        ) : (
          <Dialog open onOpenChange={close} title={C.operation}>
            {redo ? C.noRedo : C.noEdits}
          </Dialog>
        ))
      )}
    </>
  );
}
