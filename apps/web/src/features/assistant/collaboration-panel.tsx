import type { AssistantConversationDTO, CollaborationDTO } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { COLLABORATION_COPY as C } from '../../copy/collaboration.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { SESSION_COPY } from '../../copy/sessions.ts';
import { TRANSFER_COPY } from '../../copy/task-transfer.ts';
import { conversationsQuery } from './assistant.queries.ts';
import s from './collaboration.module.css';
import { collaborationsQuery } from './collaboration.queries.ts';
import { DelegationActions } from './collaboration-delegation.tsx';
import { groupOf, groups, kindOf, openCollaboration, problemOf, progressOf, requests } from './collaboration-status.ts';
import { WorkspaceDialog } from './development-workspaces.tsx';
import { StartCollaboration, WorkChoices } from './session-start.tsx';
import { startTransfer } from './transfer-request.ts';
import { tabIcon, tabLabels } from './workspace-tabs.tsx';

export function CollaborationPanel({ conversation: c }: { conversation: AssistantConversationDTO }) {
  const query = useQuery(collaborationsQuery(c.id));
  const chats = useQuery(conversationsQuery);
  const [dialog, setDialog] = useState<'develop' | 'start'>();
  const close = () => setDialog(undefined);
  const byId = new Map(chats.data?.map((c) => [c.id, c]));
  const child = (item: CollaborationDTO) => (item.kind === 'delegation' ? byId.get(item.childId) : undefined);
  const items = query.data?.items ?? [];
  const grouped = Map.groupBy(
    items.toSorted((a, b) => b.updatedAt - a.updatedAt),
    (item) => groupOf(item, child(item)),
  );
  return (
    <>
      <div className="row wrap">
        <Button icon="plus" size="sm" onClick={() => setDialog('start')}>
          {SESSION_COPY.collaborate}
        </Button>
        <Button size="sm" variant="ghost" onClick={() => startTransfer(c)}>
          {TRANSFER_COPY.action}
        </Button>
        <DelegationActions conversation={c} jobs={items.filter((item) => item.kind === 'delegation')} />
      </div>
      {query.isError && <ErrorState error={query.error} onRetry={() => void query.refetch()} />}
      {query.isPending && <p className="hint">{COMMON_COPY.loading}</p>}
      {query.isSuccess && !items.length && (
        <>
          <p className="hint">{C.empty}</p>
          <WorkChoices conversation={c} projectId={c.projectId} />
        </>
      )}
      {groups.map((group) => {
        const entries = grouped.get(group);
        if (!entries) return null;
        return (
          <section key={group} aria-label={C.group[group]}>
            <h3 className="sec-t">{C.group[group]}</h3>
            {entries.map((item) => {
              const kind = kindOf(item);
              const problem = problemOf(item);
              const count = requests(item, child(item));
              return (
                <button
                  type="button"
                  className={s.work}
                  key={kind + ':' + item.id}
                  onClick={() => openCollaboration(item)}
                >
                  <Icon name={tabIcon[kind]} />
                  <span className={s.description}>
                    <strong>{item.kind === 'task' ? item.key + ' · ' + item.title : item.title}</strong>
                    <span className="hint">
                      {item.kind === 'task' ? SESSION_COPY.task : tabLabels[kind]} · {progressOf(item)}
                    </span>
                    {problem && <span className={s.problem}>{problem}</span>}
                  </span>
                  {count > 0 && <span className={s.badge}>{C.requests(count)}</span>}
                  <Icon name="chevRight" size="sm" />
                </button>
              );
            })}
          </section>
        );
      })}
      {!c.workspace && (
        <div className="col">
          <span className="hint">{C.developHelp}</span>
          <Button size="sm" icon="folder" onClick={() => setDialog('develop')}>
            {C.develop}
          </Button>
        </div>
      )}
      {dialog === 'develop' && <WorkspaceDialog initialProjectId={c.projectId} close={close} />}
      {dialog === 'start' && <StartCollaboration conversation={c} projectId={c.projectId} close={close} />}
    </>
  );
}
