import { type AssistantConversationDTO, type CollaborationDTO, DeckStatus } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { IconButton } from '../../components/icon-button.tsx';
import { COLLABORATION_COPY as C } from '../../copy/collaboration.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { SESSION_COPY } from '../../copy/sessions.ts';
import { TRANSFER_COPY } from '../../copy/task-transfer.ts';
import { conversationsQuery } from './assistant.queries.ts';
import s from './collaboration.module.css';
import { collaborationsQuery } from './collaboration.queries.ts';
import { DelegationActions } from './collaboration-delegation.tsx';
import { PeerMessage } from './collaboration-origin.tsx';
import {
  groupOf,
  groups,
  kindOf,
  openCollaboration,
  problemOf,
  progressOf,
  requests,
  stateOf,
  workFor,
} from './collaboration-status.ts';
import { titleOf } from './conversation-menu.tsx';
import { WorkspaceDialog } from './development-workspaces.tsx';
import { StartCollaboration, WorkChoices } from './session-start.tsx';
import { startTransfer } from './transfer-request.ts';
import { revealConversation } from './workspace-state.ts';
import { tabIcon, tabLabels } from './workspace-tabs.tsx';

const marks = { waiting: 'alert', active: 'clock', completed: 'check', stopped: 'stop', failed: 'alert' } as const;

function WorkRow({ item, child }: { item: CollaborationDTO; child: AssistantConversationDTO | undefined }) {
  const kind = kindOf(item);
  const state = stateOf(item, child);
  let progress = progressOf(item);
  if (state === 'failed' && item.kind === 'knowledge_conversation') progress = C.state.failed;
  if (item.status === DeckStatus.Ready && item.problem) progress = C.deckUpdateFailed;
  const problem = problemOf(item);
  const count = requests(item, child);
  const question = item.kind === 'task' ? item.questions[0] : undefined;
  return (
    <button
      type="button"
      className={s.work}
      data-state={state}
      onClick={(event) => {
        if (item.kind === 'specialist') revealConversation(item.conversationId, event.currentTarget);
        openCollaboration(item, question?.id ?? item.inboxIds[0]);
      }}
    >
      <span className={s.symbol} data-kind={kind}>
        <Icon name={tabIcon[kind]} size="lg" />
      </span>
      <span className={s.description}>
        <strong>{item.title}</strong>
        {item.kind === 'delegation' && item.targetProjectName && <span>{item.targetProjectName}</span>}
        <span>
          {item.kind === 'task' ? `${SESSION_COPY.task} ${item.key}` : tabLabels[kind]} · {progress}
          {count > 0 && <span className={s.pending}> · {C.requests(count)}</span>}
        </span>
        {question && <span className={s.pending}>{question.title}</span>}
        {problem && <span className={s.problem}>{problem}</span>}
      </span>
      <span className={s.mark}>
        <Icon name={marks[state]} />
      </span>
    </button>
  );
}

export function CollaborationPanel({ conversation: c }: { conversation: AssistantConversationDTO }) {
  const query = useQuery(collaborationsQuery(c.id));
  const chats = useQuery(conversationsQuery);
  const [dialog, setDialog] = useState<'develop' | 'start'>();
  const [more, setMore] = useState(false);
  const close = () => setDialog(undefined);
  const byId = new Map(chats.data?.map((c) => [c.id, c]));
  const child = (item: CollaborationDTO) => (item.kind === 'delegation' ? byId.get(item.childId) : undefined);
  const items = workFor(c.id, query.data?.items ?? []);
  const messages = query.data?.messages;
  const grouped = Map.groupBy(items, (item) => groupOf(item, child(item)));
  return (
    <div className={s.panel}>
      <div className={s.header}>
        <h2>{tabLabels.collaboration}</h2>
        <Button
          icon="plus"
          onClick={() => {
            setMore(false);
            setDialog('start');
          }}
        >
          {SESSION_COPY.collaborate}
        </Button>
        <IconButton icon="more" label={C.more} aria-expanded={more} onClick={() => setMore(!more)} />
      </div>
      {query.data && <p className={s.summary}>{C.total(titleOf(c), items.length)}</p>}
      <div className={s.actions}>
        {more && (
          <Button
            size="sm"
            icon="flow"
            onClick={() => {
              setMore(false);
              startTransfer(c);
            }}
          >
            {TRANSFER_COPY.action}
          </Button>
        )}
        <DelegationActions
          conversation={c}
          jobs={items.filter((item) => item.kind === 'delegation')}
          showSummary={more}
          onSummary={() => setMore(false)}
        />
        {more && !c.workspace && (
          <>
            <Button
              size="sm"
              icon="folder"
              onClick={() => {
                setMore(false);
                setDialog('develop');
              }}
            >
              {C.develop}
            </Button>
            <span className="hint">{C.developHelp}</span>
          </>
        )}
      </div>
      {query.isError && <ErrorState error={query.error} onRetry={() => void query.refetch()} />}
      {query.isPending && <p className="hint">{COMMON_COPY.loading}</p>}
      {query.isSuccess && !items.length && !messages?.length && (
        <div className={s.empty}>
          <p>{C.empty}</p>
          <WorkChoices conversation={c} projectId={c.projectId} />
        </div>
      )}
      {groups.map((group) => {
        const entries = grouped.get(group);
        if (!entries) return null;
        return (
          <section key={group} aria-label={C.group[group]} className={s.group}>
            <h3 className={group === 'waiting' ? s.pending : undefined}>
              {C.group[group]} · {entries.length}
            </h3>
            {entries.map((item) => (
              <WorkRow key={`${item.kind}:${item.id}`} item={item} child={child(item)} />
            ))}
          </section>
        );
      })}
      {!!messages?.length && (
        <section aria-label={C.exchanges} className={s.group}>
          <h3>
            {C.exchanges} · {messages.length}
          </h3>
          {messages.map((message) => (
            <PeerMessage key={message.id} message={message} />
          ))}
        </section>
      )}
      {dialog === 'develop' && <WorkspaceDialog initialProjectId={c.projectId} close={close} />}
      {dialog === 'start' && <StartCollaboration conversation={c} projectId={c.projectId} close={close} />}
    </div>
  );
}
