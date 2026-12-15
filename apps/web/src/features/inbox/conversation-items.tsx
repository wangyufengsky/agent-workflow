import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ROUTES } from '../../app/routes.ts';
import { EXCHANGE_COPY as C } from '../../copy/continuity.ts';
import { conversationsQuery } from '../assistant/assistant.queries.ts';
import { titleOf } from '../assistant/conversation-menu.tsx';
import { originalSession } from '../assistant/reading-position.ts';
import { openPanel, openWorkspaceTab } from '../assistant/workspace-state.ts';

// 与左栏共用业务信号。补充、取消、核验后自然消失，无需另存一份可过期的收件箱条目。
export function useConversationItems() {
  const chats = useQuery(conversationsQuery);
  return (chats.data ?? []).flatMap((conversation) => {
    const activity = conversation.activity;
    if (!activity || conversation.archived) return [];
    const requests = activity.requests.map(({ requestId, budgetHeld }) => ({
      key: requestId,
      conversation,
      label: budgetHeld ? C.reviewBudget : C.needsUser,
      locate: () => openWorkspaceTab(conversation.id, { kind: 'exchange', id: requestId }),
    }));
    if (activity.uncertain)
      requests.push({
        key: conversation.id,
        conversation,
        label: C.verifyDelivery,
        locate: () => openPanel(conversation.id, 'collaboration'),
      });
    return requests;
  });
}

export function ConversationItems({
  items,
  close,
}: {
  items: ReturnType<typeof useConversationItems>;
  close?: (() => void) | undefined;
}) {
  return items.map(({ key, conversation, label, locate }) => (
    <Link
      key={key}
      className="btn"
      to={ROUTES.home}
      search={originalSession(conversation)}
      onClick={() => {
        close?.();
        locate();
      }}
    >
      {label} · {titleOf(conversation)}
    </Link>
  ));
}
