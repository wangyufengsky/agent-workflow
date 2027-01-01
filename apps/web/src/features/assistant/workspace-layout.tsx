import {
  type AssistantConversationDTO,
  ATTACHMENTS_PER_INPUT_MAX,
  InboxStatus,
  StatusTone,
  WorktreeStatus,
} from '@aw/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type CSSProperties, useCallback, useEffect, useState } from 'react';
import { queryKeys } from '../../api/query-keys.ts';
import { refreshServerQueries } from '../../api/refresh-server-queries.ts';
import { InboxPanel } from '../../app/shell/inbox-button.tsx';
import { TaskPanel } from '../../app/shell/task-panel.tsx';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { isOverlayOpen } from '../../components/overlay.ts';
import { toast } from '../../components/toast.tsx';
import { ASSISTANT_BROWSER_COPY } from '../../copy/assistant.ts';
import { ATTACHMENTS_COPY } from '../../copy/attachments.ts';
import { SSH_COPY } from '../../copy/ssh.ts';
import { TABS_COPY } from '../../copy/workspace-tabs.ts';
import { useUiStore } from '../../state/ui.store.ts';
import { useTextDraft } from '../../state/use-text-draft.ts';
import { useAttachmentDraft } from '../attachments/use-attachment-draft.ts';
import { personalTabsQuery } from '../browser/personal-access.tsx';
import { inboxQuery } from '../inbox/inbox.queries.ts';
import { InboxCard } from '../inbox/inbox-card.tsx';
import { MyPreview } from '../preview/my-preview.tsx';
import { previewQuery } from '../preview/preview.queries.ts';
import { CommandPanel } from '../ssh/command-panel.tsx';
import { ServerStatus } from '../ssh/identity.tsx';
import { selectionQuery } from '../ssh/servers.queries.ts';
import { taskQuery, tasksQuery } from '../tasks/tasks.queries.ts';
import { AttemptLinks, AttemptView } from './browser-activity.tsx';
import { BrowserSurface } from './browser-surface.tsx';
import { BusinessDetail } from './business-detail.tsx';
import { collaborationsQuery } from './collaboration.queries.ts';
import { DelegationDetail } from './collaboration-delegation.tsx';
import { MaterialDetail } from './collaboration-materials.tsx';
import { CollaborationPanel } from './collaboration-panel.tsx';
import { kindOf } from './collaboration-status.ts';
import { TaskDetail } from './collaboration-task.tsx';
import { ConversationToolsPane } from './conversation-tools.tsx';
import { WorkspaceDialog } from './development-workspaces.tsx';
import { usePane, useWide } from './pane.tsx';
import { TerminalPanel, useTerminals } from './terminal-panel.tsx';
import s from './workspace.module.css';
import { WorkspaceChangesPane } from './workspace-changes.tsx';
import { WorkspaceContext } from './workspace-context.tsx';
import { WorkspaceFiles } from './workspace-files.tsx';
import { WorkspaceStart } from './workspace-start.tsx';
import {
  closeTab,
  currentTab,
  inWorkspace,
  openPanel,
  tabKey,
  updateWorkbench,
  useTabScroll,
  useWorkbench,
} from './workspace-state.ts';
import { tabLabels, WorkspaceTabs } from './workspace-tabs.tsx';
import { WorkspaceToolsPane } from './workspace-tools.tsx';

type Props = { conversation: AssistantConversationDTO };
function MaterialRequests({ attemptId }: { attemptId: string }) {
  const query = useQuery(inboxQuery({ status: InboxStatus.Open, blocking: true, attemptId }));
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  if (!query.data?.length) return null;
  return (
    <div className={s.requests}>
      {query.data.map((r) => (
        <InboxCard key={r.id} item={r} showTask={false} />
      ))}
    </div>
  );
}
function HomePreview({ id, taskId, closePage }: { id: string; taskId: string; closePage: () => void }) {
  const task = useQuery(taskQuery(taskId));
  const ready = !task.data?.browserTest && task.data?.git.worktreeStatus === WorktreeStatus.Ready;
  const preview = useQuery({ ...previewQuery(taskId), enabled: ready });
  if (task.isError || preview.isError) return <ErrorState error={task.error ?? preview.error} />;
  if (task.data?.browserTest)
    return (
      <div className={s.column}>
        <strong>{task.data.title}</strong>
        <AttemptLinks id={id} taskId={taskId} title={task.data.title} testOnly />
      </div>
    );
  if (task.data !== undefined && !ready) return <p className="hint">{ASSISTANT_BROWSER_COPY.previewUnavailable}</p>;
  return task.data === undefined || preview.data === undefined ? null : (
    <>
      <AttemptLinks id={id} taskId={taskId} title={task.data.title} />
      <MyPreview task={task.data} preview={preview.data} active closePage={closePage} />
    </>
  );
}

function TerminalWorkspace({ conversation: c }: Props) {
  const [choosing, choose] = useState(false);
  return (
    <div className={s.column}>
      <Button onClick={() => choose(true)}>{TABS_COPY.choose}</Button>
      {choosing && (
        <WorkspaceDialog
          source={c}
          initialProjectId={c.projectId}
          onOpened={(id) => openPanel(id, 'terminal')}
          close={() => choose(false)}
        />
      )}
    </div>
  );
}

function Terminal({ conversation: c, list }: { list: ReturnType<typeof useTerminals> } & Props) {
  const reserved = useWorkbench(c.id).refs?.length ?? 0;
  const files = useAttachmentDraft(reserved, c.id);
  const [draft, setDraft] = useTextDraft(`assistant:${c.id}`);
  return (
    <TerminalPanel
      list={list}
      conversation={c}
      onClose={() => {
        openPanel(c.id, null);
        useUiStore.getState().focusHomeInput();
      }}
      onAttach={(file) => {
        if (files.items.length + reserved >= ATTACHMENTS_PER_INPUT_MAX)
          toast(ATTACHMENTS_COPY.tooMany, StatusTone.Danger);
        else files.addFiles([file]);
        useUiStore.getState().focusHomeInput();
      }}
      onSendText={(text) => {
        setDraft([draft, text].filter(Boolean).join('\n'));
        useUiStore.getState().focusHomeInput();
      }}
    />
  );
}
export function WorkspaceRail({ conversation: c }: Props) {
  const view = useWorkbench(c.id);
  const tab = currentTab(view);
  const scroll = useTabScroll(c.id);
  // 首次打开服务器时给常见的 80 列终端留足空间，手动调过的工作台宽度照旧优先。
  const pane = usePane('browser', Math.round(window.innerWidth * (tab?.kind === 'server' ? 0.45 : 0.39)), 320, 960);
  const wide = useWide(1040);
  const list = useTerminals(
    c.id,
    tab?.kind === 'terminal' ? tab.id : undefined,
    !!c.workspace && view.tabs.some((t) => t.kind === 'terminal'),
  );
  const names = new Map(list.data?.map((t) => [t.id, t.title]));
  const chosen = useQuery({ ...selectionQuery(c.id), enabled: view.tabs.some((t) => t.kind === 'server') });
  const targets = chosen.data?.items ?? [];
  const serverTab = tab?.kind === 'server' ? targets.find((server) => server.id === tab.id) : undefined;
  for (const server of targets) {
    const same = targets.filter((item) => item.name === server.name);
    const title =
      same.length === 1
        ? server.name
        : same.filter((item) => item.environment === server.environment).length > 1
          ? SSH_COPY.location(server)
          : [server.environment, server.name].filter(Boolean).join(' · ');
    names.set('server:' + server.id, title);
  }
  const work = useQuery(collaborationsQuery(c.id));
  for (const item of work.data?.items ?? []) names.set(kindOf(item) + ':' + item.id, item.title);
  const tasks = useQuery({ ...tasksQuery(), enabled: view.tabs.some((t) => 'taskId' in t) });
  for (const task of tasks.data ?? []) names.set(task.id, task.key);
  const pages = useQuery({ ...personalTabsQuery, enabled: false }).data;
  const grant = pages?.access;
  for (const page of pages?.tabs ?? []) {
    const title = page.title || tabLabels.browser;
    const watched = grant?.conversationId === c.id && grant.tabId === page.tabId && grant.mode !== 'read';
    names.set(page.tabId, watched ? title + ' · ' + TABS_COPY.live : title);
  }
  const qc = useQueryClient();
  const close = useCallback(() => {
    openPanel(c.id, null);
    useUiStore.getState().focusHomeInput();
  }, [c.id]);
  useEffect(() => {
    const handle = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || isOverlayOpen()) return;
      if (e.target instanceof Element && e.target.closest('.xterm,input,textarea,[contenteditable]')) return;
      e.preventDefault();
      if (view.expanded) updateWorkbench(c.id, { expanded: false });
      else close();
    };
    window.addEventListener('keydown', handle);
    return () => window.removeEventListener('keydown', handle);
  }, [c.id, view.expanded, close]);
  if (!tab) return null;
  const panel = tab.kind === 'file' ? 'files' : tab.kind === 'diff' ? 'changes' : tab.kind;
  const width: CSSProperties & { '--rail-width': string } = { '--rail-width': pane.width + 'px' };
  const refresh = () => {
    void refreshServerQueries(qc, queryKeys.assistantTodos(c.id));
    for (const queryKey of [
      ['workspace', c.id],
      queryKeys.assistantFiles(c.id),
      ['file-index', c.id],
      ['context', 'assistant', c.id],
    ])
      void qc.invalidateQueries({ queryKey });
  };
  const wrong =
    ('workspaceId' in tab && c.workspace?.id !== tab.workspaceId) ||
    ('projectId' in tab && (c.workspace || c.projectId !== tab.projectId));
  const material =
    (tab.kind === 'knowledge' || tab.kind === 'deck') &&
    work.data?.items.find((item) => kindOf(item) === tab.kind && item.id === tab.id);
  return (
    <aside className={s.rail} aria-label={tabLabels[panel]} style={width} data-expanded={view.expanded || undefined}>
      {!view.expanded && wide && pane.handle}
      <WorkspaceTabs
        id={c.id}
        names={names}
        status={
          serverTab && (
            <ServerStatus
              server={serverTab}
              environment={!targets.some((other) => other.id !== serverTab.id && other.name === serverTab.name)}
            />
          )
        }
        refresh={['files', 'changes', 'tools', 'context'].includes(panel) ? refresh : undefined}
        close={close}
      />
      {wrong ? (
        <p role="status">{TABS_COPY.wrongWorkspace}</p>
      ) : (
        <div
          ref={tab.kind === 'tasks' || tab.kind === 'inbox' ? scroll : undefined}
          className={s.body}
          key={tabKey(tab)}
        >
          {tab.kind === 'server' && (
            <CommandPanel
              conversationId={c.id}
              serverId={tab.id}
              panel={tab.panel}
              operationId={tab.operationId}
              close={close}
            />
          )}
          {tab.kind === 'start' && <WorkspaceStart c={c} tab={tab} names={names} />}
          {tab.kind === 'inbox' && <InboxPanel conversationId={c.id} />}
          {tab.kind === 'tasks' && <TaskPanel conversationId={c.id} />}
          {tab.kind === 'collaboration' && (
            <div ref={scroll} className={s.column}>
              <CollaborationPanel conversation={c} />
            </div>
          )}
          {'businessRef' in tab && (
            <div className={s.column} ref={scroll}>
              <BusinessDetail tab={tab} conversationId={c.id} />
            </div>
          )}
          {tab.kind === 'delegation' && (
            <div ref={scroll} className={s.column}>
              <DelegationDetail conversation={c} id={tab.id} />
            </div>
          )}
          {tab.kind === 'task' && (
            <div ref={scroll} className={s.column}>
              <TaskDetail conversationId={c.id} tab={tab} />
            </div>
          )}
          {material && 'attemptId' in material && material.attemptId !== null && material.inboxIds.length > 0 && (
            <MaterialRequests attemptId={material.attemptId} />
          )}
          {(tab.kind === 'knowledge' || tab.kind === 'deck') && (
            <MaterialDetail kind={tab.kind} conversation={c} id={tab.id} />
          )}
          {tab.kind === 'context' && <WorkspaceContext conversation={c} />}
          {tab.kind === 'tools' &&
            (inWorkspace(c) ? <WorkspaceToolsPane conversation={c} /> : <ConversationToolsPane conversation={c} />)}
          {panel === 'files' && <WorkspaceFiles conversation={c} />}
          {panel === 'changes' && (inWorkspace(c) || c.projectId !== null) && <WorkspaceChangesPane conversation={c} />}
          {tab.kind === 'terminal' &&
            (inWorkspace(c) ? <Terminal conversation={c} list={list} /> : <TerminalWorkspace conversation={c} />)}
          {tab.kind === 'browser' && (
            <div className={s.web}>
              <BrowserSurface besideConversation workspace={{ id: c.id, tabId: tab.id }} />
            </div>
          )}
          {'taskId' in tab && <AttemptView conversationId={c.id} tab={tab} />}
          {tab.kind === 'preview' && (
            <HomePreview id={c.id} taskId={tab.id} closePage={() => closeTab(c.id, tabKey(tab))} />
          )}
        </div>
      )}
    </aside>
  );
}
