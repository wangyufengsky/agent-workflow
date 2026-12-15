import { type InboxItemDTO, InboxStatus } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ErrorState } from '../../components/error-state.tsx';
import { NAV_COPY } from '../../copy/nav.ts';
import { INBOX_COPY as C } from '../../copy/tasks.ts';
import { conversationsQuery } from '../../features/assistant/assistant.queries.ts';
import { titleOf } from '../../features/assistant/conversation-menu.tsx';
import { locateMessage } from '../../features/assistant/reading-position.ts';
import { ConversationItems, useConversationItems } from '../../features/inbox/conversation-items.tsx';
import { inboxCountQuery, inboxQuery } from '../../features/inbox/inbox.queries.ts';
import { InboxCard } from '../../features/inbox/inbox-card.tsx';
import { ROUTES } from '../routes.ts';

function useApprovals() {
  return (useQuery(conversationsQuery).data ?? []).flatMap((c) => {
    return [...c.pendingPermissions.map((p) => p.permissionId), ...c.pendingConfirmationIds].map((key) => ({
      conversation: c,
      key,
    }));
  });
}

export function useInboxCount() {
  return (useQuery(inboxCountQuery).data ?? 0) + useApprovals().length + useConversationItems().length;
}
export function InboxPanel({ conversationId, ...callbacks }: { conversationId: string; onHandoff?: () => void }) {
  const approvals = useApprovals();
  const attention = useConversationItems();
  const blocking = useQuery(inboxQuery({ status: InboxStatus.Open, blocking: true }));
  const deliveries = useQuery(inboxQuery({ status: InboxStatus.Open, blocking: false }));
  return (
    <section key={conversationId} className="col" aria-label={NAV_COPY.inbox}>
      <Link to={ROUTES.inbox} className="btn">
        {C.viewAll}
      </Link>
      {blocking.isError && <ErrorState error={blocking.error} onRetry={() => void blocking.refetch()} />}
      {deliveries.isError && <ErrorState error={deliveries.error} onRetry={() => void deliveries.refetch()} />}
      <ConversationItems items={attention} close={callbacks.onHandoff} />
      {approvals.map(({ conversation, key }) => (
        <Link
          key={key}
          className="btn"
          to={ROUTES.home}
          search={{ conversation: conversation.id }}
          onClick={() => {
            locateMessage(conversation.id, key);
          }}
        >
          {titleOf(conversation)}
        </Link>
      ))}
      {blocking.data !== undefined && deliveries.data !== undefined && (
        <InboxGroups
          {...callbacks}
          conversationId={conversationId}
          hasApprovals={approvals.length + attention.length > 0}
          blocking={blocking.data}
          deliveries={deliveries.data}
        />
      )}
    </section>
  );
}

function InboxGroups({
  hasApprovals,
  blocking,
  deliveries,
  ...callbacks
}: {
  onHandoff?: () => void;
  conversationId: string;
  hasApprovals: boolean;
  blocking: InboxItemDTO[];
  deliveries: InboxItemDTO[];
}) {
  return (
    <div className="col">
      {!hasApprovals && blocking.length === 0 && (
        <p className="hint">{deliveries.length === 0 ? C.empty : C.noneWaiting}</p>
      )}
      {blocking.map((item) => (
        <InboxCard key={item.id} item={item} {...callbacks} />
      ))}
      {deliveries.length > 0 && (
        <>
          <h3 className="sec-t">{C.toMerge}</h3>
          {deliveries.map((item) => (
            <InboxCard key={item.id} item={item} {...callbacks} />
          ))}
        </>
      )}
    </div>
  );
}
