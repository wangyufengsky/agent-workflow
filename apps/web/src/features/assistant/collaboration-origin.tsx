import {
  type BusinessReference,
  type CollaborationSourceKind,
  collaborationSourceOp,
  type SessionMessageDTO,
  type TaskDetailDTO,
} from '@aw/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useCallback } from 'react';
import { callOperation } from '../../api/client.ts';
import { ROUTES } from '../../app/routes.ts';
import { ErrorState } from '../../components/error-state.tsx';
import { ASSISTANT_COPY } from '../../copy/assistant.ts';
import { COLLABORATION_COPY } from '../../copy/collaboration.ts';
import { TRANSFER_COPY as C } from '../../copy/task-transfer.ts';
import { useUiStore } from '../../state/ui.store.ts';
import { ClampedText } from '../stream/clamped-text.tsx';
import { conversationsQuery } from './assistant.queries.ts';
import { useAssistantPage } from './assistant-page.ts';
import styles from './collaboration.module.css';
import { allCollaborationsQuery } from './collaboration.queries.ts';
import { QuoteButton } from './conversation-references.tsx';
import { locateMessage, originalSession } from './reading-position.ts';
import { useSourceVisit } from './source-location.ts';
import { businessSelection } from './work-navigation.ts';
import { addWorkReference, openPanel, revealConversation, type WorkSelection } from './workspace-state.ts';

const PEER_PREVIEW_LINES = 3;

export function PeerMessage({ message }: { message: SessionMessageDTO }) {
  const label = COLLABORATION_COPY.peer(
    message.outgoing,
    message.projectName ?? ASSISTANT_COPY.generalConversation,
    message.peerTitle || ASSISTANT_COPY.untitled,
  );
  return (
    <ClampedText
      className={styles.peer}
      text={message.content}
      lines={PEER_PREVIEW_LINES}
      heading={
        <>
          <Link
            to={ROUTES.home}
            search={{ conversation: message.peerId, original: true }}
            className={styles.pill}
            data-outgoing={message.outgoing}
            title={label}
          >
            {label}
          </Link>
          <QuoteButton citation={{ kind: 'card', text: `${label}\n${message.content}` }} />
        </>
      }
    />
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

// 表内只显示引用按钮，整页保留一处返回原讨论的入口。来源由现有查询缓存共享。
export function BusinessOrigin({
  target,
  title,
  position,
  compact = false,
  conversationId,
}: {
  target: BusinessReference;
  title: string;
  position?: string | undefined;
  compact?: boolean;
  conversationId?: string;
}) {
  return (
    <CollaborationOrigin
      kind={target.kind}
      id={target.id}
      compact={compact}
      selection={() => businessSelection(target, title, position)}
      conversationId={conversationId}
    />
  );
}

export function MissingWorkPosition() {
  return (
    <p role="status" className="banner warn">
      {COLLABORATION_COPY.positionMissing}
    </p>
  );
}

// 只在访问或选中位置变化时聚焦。后台刷新工作状态不能抢走用户焦点。
export function useWorkFocus(position: string | undefined) {
  const visit = useSourceVisit();
  return useCallback(
    (node: HTMLElement | null) => {
      if (!node || !position) return;
      node.dataset.workVisit = visit ?? position;
      node.focus({ preventScroll: true });
      node.scrollIntoView({ block: 'center', inline: 'nearest' });
    },
    [position, visit],
  );
}

export function CollaborationOrigin({
  selection,
  kind,
  id,
  conversationId,
  compact = false,
}: {
  compact?: boolean;
  selection?: () => WorkSelection;
  kind: CollaborationSourceKind;
  id: string;
  conversationId?: string | undefined;
}) {
  const query = useQuery({
    queryKey: ['collaboration-source', kind, id],
    queryFn: () => callOperation(collaborationSourceOp, { kind, id }),
  });
  if (compact && !query.data?.source?.available) return null;
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  const origin = query.data?.source;
  if (!origin) return null;
  if (!origin.available)
    return <span className="hint">{kind === 'task' ? C.deleted : COLLABORATION_COPY.sourceRemoved}</span>;
  return <OriginActions origin={origin} selection={selection} conversationId={conversationId} compact={compact} />;
}

function OriginActions({
  origin,
  selection,
  conversationId,
  compact,
}: {
  compact?: boolean;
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
          onClick={(event) => {
            addWorkReference(origin.conversationId, selection());
            if (conversationId === origin.conversationId) {
              revealConversation(conversationId, event.currentTarget);
              useUiStore.getState().focusHomeInput();
              return;
            }
            useUiStore.setState({ assistantOpen: true, assistantRecipient: { id: origin.conversationId } });
          }}
        >
          {COLLABORATION_COPY.askParent}
        </button>
      )}
      {!compact && (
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
      )}
    </span>
  );
}
