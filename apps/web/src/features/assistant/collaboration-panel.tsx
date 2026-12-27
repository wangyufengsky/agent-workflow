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
import { groupOf, groups, kindOf, problemOf, progressOf, requests, stateOf, workFor } from './collaboration-status.ts';
import { titleOf } from './conversation-menu.tsx';
import { WorkspaceDialog } from './development-workspaces.tsx';
import { locateMessage } from './reading-position.ts';
import { StartCollaboration, WorkChoices } from './session-start.tsx';
import { startTransfer } from './transfer-request.ts';
import { WorkMenu } from './work-menu.tsx';
import { useOpenWork } from './work-navigation.ts';
import { revealConversation } from './workspace-state.ts';
import { tabIcon, tabLabels } from './workspace-tabs.tsx';

const marks = { waiting: 'alert', active: 'clock', completed: 'check', stopped: 'stop', failed: 'alert' } as const;

function WorkRow({ item, child }: { item: CollaborationDTO; child: AssistantConversationDTO | undefined }) {
  const openWork = useOpenWork();
  const kind = kindOf(item);
  const state = stateOf(item, child);
  let progress = progressOf(item, child);
  if (state === 'failed' && item.kind === 'knowledge_conversation') progress = C.state.failed;
  if (item.status === DeckStatus.Ready && item.problem) progress = C.deckUpdateFailed;
  const problem = problemOf(item);
  const count = requests(item, child);
  const question = item.kind === 'task' ? item.questions[0] : undefined;
  return (
    <div className={s.workRow} data-testid="work-row">
      <button
        type="button"
        data-testid="work-title"
        className={s.work}
        data-state={state}
        onClick={(event) => {
          if (item.kind === 'git_review' && item.processSeq) {
            revealConversation(item.conversationId, event.currentTarget);
            return locateMessage(item.conversationId, String(item.processSeq), true);
          }
          openWork(item, { source: event.currentTarget });
        }}
      >
        <span className={s.symbol} data-kind={kind}>
          <Icon name={tabIcon[kind]} size="lg" />
        </span>
        <span className={s.description}>
          <span className={s.titleRow}>
            <strong className="ellipsis">{item.title}</strong>
          </span>
          {item.kind === 'delegation' && item.targetProjectName && (
            <span className={s.meta}>{item.targetProjectName}</span>
          )}
          <span className={s.meta}>
            <span className={s.kindPill} data-kind={kind}>
              {item.kind === 'task' ? `${SESSION_COPY.task} ${item.key}` : tabLabels[kind]}
            </span>
            {' · '}
            {progress}
            {count > 0 && <span className={s.pendingPill}>{C.requests(count)}</span>}
          </span>
          {question && <span className={s.questionPill}>{question.title}</span>}
          {problem && <span className={s.problem}>{problem}</span>}
        </span>
        <span className={s.mark} data-state={state}>
          {state === 'active' ? <span className={s.liveDot} aria-hidden="true" /> : <Icon name={marks[state]} />}
        </span>
      </button>
      {item.kind !== 'specialist' && <WorkMenu item={item} />}
    </div>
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
  const waitingCount = items.reduce((sum, item) => sum + requests(item, child(item)), 0);
  const activeCount = grouped.get('active')?.length ?? 0;
  return (
    <div className={s.panel}>
      <div className={s.rootCard}>
        <div className={s.header}>
          <span className={s.rootIcon} aria-hidden="true">
            <Icon name="message" size="sm" />
          </span>
          <div className={s.rootHeading}>
            <div className={s.rootTitleRow}>
              <h2 className="ellipsis">{titleOf(c)}</h2>
              <span className={s.rootTag}>{C.rootSession}</span>
            </div>
            {query.data && (
              <div className={s.rootMeta}>
                <span>{C.total(titleOf(c), items.length)}</span>
                {waitingCount > 0 && (
                  <span className={s.summaryChip} data-tone="waiting">
                    <span className={s.chipDot} aria-hidden="true" />
                    {C.waitingCount(waitingCount)}
                  </span>
                )}
                {activeCount > 0 && (
                  <span className={s.summaryChip} data-tone="active">
                    <span className={s.chipDot} aria-hidden="true" />
                    {C.liveCount(activeCount)}
                  </span>
                )}
              </div>
            )}
          </div>
          <div className={s.headerControls}>
            <Button
              size="sm"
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
        </div>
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
            <h3 className={s.groupHeading} data-group={group}>
              <span className={s.groupDot} data-group={group} aria-hidden="true" />
              <span>{C.group[group]}</span>
              {' · '}
              <span className={s.groupCount}>{entries.length}</span>
            </h3>
            <div className={s.groupList}>
              {entries.map((item) => (
                <WorkRow key={`${item.kind}:${item.id}`} item={item} child={child(item)} />
              ))}
            </div>
          </section>
        );
      })}
      {!!messages?.length && (
        <section aria-label={C.exchanges} className={s.group}>
          <h3 className={s.groupHeading}>
            <span>{C.exchanges}</span>
            <span className={s.groupCount}>{messages.length}</span>
          </h3>
          <div className={s.groupList}>
            {messages.map((message) => (
              <PeerMessage key={message.id} message={message} />
            ))}
          </div>
        </section>
      )}
      {dialog === 'develop' && <WorkspaceDialog initialProjectId={c.projectId} close={close} />}
      {dialog === 'start' && <StartCollaboration conversation={c} projectId={c.projectId} close={close} />}
    </div>
  );
}
