import { collaborationSourceOp, type SessionMessageDTO } from '@aw/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { callOperation } from '../../api/client.ts';
import { ROUTES } from '../../app/routes.ts';
import { ErrorState } from '../../components/error-state.tsx';
import { ASSISTANT_COPY } from '../../copy/assistant.ts';
import { COLLABORATION_COPY } from '../../copy/collaboration.ts';
import { TRANSFER_COPY as C } from '../../copy/task-transfer.ts';
import { conversationsQuery } from './assistant.queries.ts';
import styles from './collaboration.module.css';
import { locateMessage, originalSession } from './reading-position.ts';
import { openPanel, revealConversation } from './workspace-state.ts';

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

export function CollaborationOrigin({
  kind,
  id,
  conversationId,
}: {
  kind: 'task' | 'knowledge_conversation' | 'deck';
  id: string;
  conversationId?: string | undefined;
}) {
  const client = useQueryClient();
  const query = useQuery({
    queryKey: ['collaboration-source', kind, id],
    queryFn: () => callOperation(collaborationSourceOp, { kind, id }),
  });
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  const origin = query.data?.source;
  if (!origin) return null;
  if (!origin.available)
    return <span className="hint">{kind === 'task' ? C.deleted : COLLABORATION_COPY.sourceRemoved}</span>;
  const source = client.getQueryData(conversationsQuery.queryKey)?.find((chat) => chat.id === origin.conversationId);
  return (
    <Link
      to={ROUTES.home}
      search={source ? originalSession(source) : { conversation: origin.conversationId, original: true }}
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
        if (!window.matchMedia('(min-width: 1040px)').matches) openPanel(origin.conversationId, null);
        else
          revealConversation(origin.conversationId, conversationId === origin.conversationId ? e.currentTarget : null);
        if (origin.seq !== null) locateMessage(origin.conversationId, String(origin.seq));
      }}
    >
      {C.source}
    </Link>
  );
}
