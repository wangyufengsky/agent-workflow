import { collaborationSourceOp, type SessionMessageDTO, type TaskDetailDTO } from '@aw/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { callOperation } from '../../api/client.ts';
import { ROUTES } from '../../app/routes.ts';
import { ErrorState } from '../../components/error-state.tsx';
import { ASSISTANT_COPY } from '../../copy/assistant.ts';
import { COLLABORATION_COPY } from '../../copy/collaboration.ts';
import { TRANSFER_COPY as C } from '../../copy/task-transfer.ts';
import { useUiStore } from '../../state/ui.store.ts';
import { conversationsQuery } from './assistant.queries.ts';
import { useAssistantPage } from './assistant-page.ts';
import styles from './collaboration.module.css';
import { allCollaborationsQuery } from './collaboration.queries.ts';
import { locateMessage, originalSession } from './reading-position.ts';
import { addWorkReference, openPanel, revealConversation, type WorkSelection } from './workspace-state.ts';

export function PeerMessage({ message }: { message: SessionMessageDTO }) {
  const label = COLLABORATION_COPY.peer(
    message.outgoing,
    message.projectName ?? ASSISTANT_COPY.generalConversation,
    message.peerTitle || ASSISTANT_COPY.untitled,
  );
  return (
    <div className={styles.peer}>
      <Link
        to={ROUTES.home}
        search={{ conversation: message.peerId, original: true }}
        className={styles.pill}
        data-outgoing={message.outgoing}
        title={label}
      >
        {label}
      </Link>
      <p>{message.content}</p>
    </div>
  );
}

export function TaskOrigin({ task }: { task: TaskDetailDTO }) {
  const { nodeId } = useAssistantPage().params;
  const node = task.nodes.find((n) => n.id === nodeId);
  return (
    <CollaborationOrigin
      kind="task"
      id={task.id}
      selection={() => ({
        ref: { kind: 'task', id: task.id, nodeId: node?.id },
        label: COLLABORATION_COPY.step(task.key, node?.title ?? task.title),
      })}
    />
  );
}

export function ChildOrigin({ id }: { id: string }) {
  const job = useQuery({ ...allCollaborationsQuery, enabled: false }).data?.items.find(
    (item) => item.kind === 'delegation' && item.childId === id,
  );
  if (!job) return null;
  return (
    <OriginActions
      origin={job}
      selection={() => ({ ref: { kind: 'delegation', id: job.id }, label: COLLABORATION_COPY.childResult(job.title) })}
    />
  );
}

export function CollaborationOrigin({
  selection,
  kind,
  id,
  conversationId,
}: {
  selection?: () => WorkSelection;
  kind: 'task' | 'knowledge_conversation' | 'deck';
  id: string;
  conversationId?: string | undefined;
}) {
  const query = useQuery({
    queryKey: ['collaboration-source', kind, id],
    queryFn: () => callOperation(collaborationSourceOp, { kind, id }),
  });
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  const origin = query.data?.source;
  if (!origin) return null;
  if (!origin.available)
    return <span className="hint">{kind === 'task' ? C.deleted : COLLABORATION_COPY.sourceRemoved}</span>;
  return <OriginActions origin={origin} selection={selection} conversationId={conversationId} />;
}

function OriginActions({
  origin,
  selection,
  conversationId,
}: {
  origin: { conversationId: string; seq: number | null };
  selection?: (() => WorkSelection) | undefined;
  conversationId?: string | undefined;
}) {
  const client = useQueryClient();
  const source = client.getQueryData(conversationsQuery.queryKey)?.find((chat) => chat.id === origin.conversationId);
  return (
    <span className={styles.origin}>
      {selection && (
        <button
          type="button"
          className="btn sm"
          onClick={() => {
            addWorkReference(origin.conversationId, selection());
            useUiStore.setState({ assistantOpen: true, assistantRecipient: { id: origin.conversationId } });
          }}
        >
          {COLLABORATION_COPY.askParent}
        </button>
      )}
      <Link
        to={ROUTES.home}
        search={source ? originalSession(source) : { conversation: origin.conversationId, original: true }}
        onClick={(e) => {
          if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
          if (!window.matchMedia('(min-width: 1040px)').matches) openPanel(origin.conversationId, null);
          else
            revealConversation(
              origin.conversationId,
              conversationId === origin.conversationId ? e.currentTarget : null,
            );
          if (origin.seq !== null) locateMessage(origin.conversationId, String(origin.seq));
        }}
      >
        {C.source}
      </Link>
    </span>
  );
}
