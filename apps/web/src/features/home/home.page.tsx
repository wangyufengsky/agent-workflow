import {
  type AssistantConversationDTO,
  AssistantForm,
  AttachmentSource,
  attachmentIdsSchema,
  browserTestScopeSchema,
  ErrorCode,
  functionalTestScopeSchema,
  isProductionSshEnvironment,
} from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { getRouteApi, Link, useNavigate } from '@tanstack/react-router';
import { type RefObject, useEffect, useRef } from 'react';

import { ROUTE_IDS, ROUTES } from '../../app/routes.ts';
import { SidebarToggle } from '../../app/shell/sidebar-toggle.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { DEV_COPY as D } from '../../copy/assistant-workbench.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { ERROR_COPY } from '../../copy/errors.ts';
import { HOME_COPY as C } from '../../copy/home.ts';
import { SESSION_COPY } from '../../copy/sessions.ts';
import { SSH_COPY } from '../../copy/ssh.ts';
import { WORKBENCH_COPY } from '../../copy/workbench.ts';
import { TABS_COPY as T } from '../../copy/workspace-tabs.ts';
import { usePendingForm, useUiStore } from '../../state/ui.store.ts';
import { conversationsQuery } from '../assistant/assistant.queries.ts';
import { BrowserActivity } from '../assistant/browser-activity.tsx';
import { collaborationsQuery } from '../assistant/collaboration.queries.ts';
import { ChildOrigin } from '../assistant/collaboration-origin.tsx';
import { ConversationContinuation } from '../assistant/conversation-continuation.tsx';
import { ConversationMenu, titleOf } from '../assistant/conversation-menu.tsx';
import { ConversationProjectSelect } from '../assistant/conversation-project-select.tsx';
import { DevelopmentControls, type DevelopmentHandle } from '../assistant/development-controls.tsx';
import { MessageList } from '../assistant/message-list.tsx';
import { PinnedTodoBar } from '../assistant/pinned-todo-bar.tsx';
import { originalSession } from '../assistant/reading-position.ts';
import { SessionTimerButton } from '../assistant/session-timers.tsx';
import { SourceBar } from '../assistant/source-bar.tsx';
import { WaitBar } from '../assistant/wait-bar.tsx';
import rail from '../assistant/workspace.module.css';
import { WorkspaceRail } from '../assistant/workspace-layout.tsx';
import {
  changesQuery,
  currentTab,
  newWorkspaceTab,
  openPanel,
  restoreWorkspace,
  showServer,
  toggleWorkspace,
  useAutoOpenDiff,
  useWorkbench,
} from '../assistant/workspace-state.ts';
import { attachmentQuery } from '../attachments/attachments.api.ts';
import { projectsQuery } from '../projects/projects.queries.ts';
import { selectionQuery } from '../ssh/servers.queries.ts';
import styles from './home.module.css';
import { HomeComposer } from './home-composer.tsx';

const route = getRouteApi(ROUTE_IDS.home);
function HomeConversation({
  conversation,
  conversations,
  composer,
  development,
  onProjectChange,
}: {
  conversation: AssistantConversationDTO;
  conversations: readonly AssistantConversationDTO[];
  composer: React.ReactNode;
  development: RefObject<DevelopmentHandle | null>;
  onProjectChange: (id: string | null) => void;
}) {
  const navigate = useNavigate();
  const projects = useQuery(projectsQuery).data;
  const view = useWorkbench(conversation.id);
  const count = useQuery(collaborationsQuery(conversation.id)).data?.items.length ?? 0;
  useAutoOpenDiff(conversation);
  const changes = useQuery(changesQuery(conversation));
  const diffCount = changes.data?.files.length ?? 0;
  const parent = conversation.delegationParentId
    ? conversations.find((item) => item.id === conversation.delegationParentId)
    : undefined;
  const browser = view.open && currentTab(view)?.kind === 'browser';
  const activeTab = view.open ? currentTab(view) : undefined;
  const activeKind = activeTab?.kind;
  const selected = useQuery(selectionQuery(conversation.id)).data;
  const current = selected?.items.find((item) => item.id === selected.currentServerId);
  const collabLabel = count > 0 ? `${T.collaboration} ${count}` : T.collaboration;
  const browserLabel = browser ? WORKBENCH_COPY.closeBrowser : WORKBENCH_COPY.splitBrowser;
  const toggleLabel = view.open ? D.close : T.open;
  useEffect(() => {
    if (conversation.workspace) restoreWorkspace(conversation.id);
  }, [conversation.id, conversation.workspace]);
  // The panel shows the same conversation once the user leaves the page (D112).
  useEffect(() => {
    useUiStore.setState({ activeConversationId: conversation.id });
  }, [conversation.id]);
  const select = (id: string) =>
    void navigate({ to: ROUTES.home, search: (s) => ({ projectId: s.projectId, conversation: id }) });
  return (
    <ConversationContinuation conversation={conversation} onContinued={select}>
      <div className={rail.stack}>
        <div className={styles.conversation}>
          <div className={styles.conversationMain}>
            <section className={styles.header} data-window-bar aria-label={T.toolbar}>
              <SidebarToggle />
              <div className={styles.name}>
                {parent && (
                  <>
                    <Link
                      className={styles.breadcrumbParent}
                      to={ROUTES.home}
                      search={originalSession(parent)}
                      aria-label={SESSION_COPY.parent}
                      title={titleOf(parent)}
                      onClick={() => openPanel(parent.id, 'collaboration')}
                    >
                      <Icon name="chevLeft" size="sm" />
                      <span className="ellipsis">{titleOf(parent)}</span>
                    </Link>
                    <span className={styles.breadcrumbSep} aria-hidden="true">
                      /
                    </span>
                  </>
                )}
                <ConversationMenu home conversations={conversations} active={conversation} onSelect={select} />
              </div>
              <div className={styles.headerActions}>
                <div className={styles.headerContext}>
                  <div className={styles.project}>
                    <ConversationProjectSelect
                      value={conversation.projectId}
                      projects={projects ?? []}
                      onChange={onProjectChange}
                    />
                  </div>
                  <DevelopmentControls ref={development} conversation={conversation} placement="header" />
                </div>
                <div className={styles.headerCapsule}>
                  {current &&
                    (activeTab?.kind !== 'server' || activeTab.id !== current.id) &&
                    (() => {
                      const prod = isProductionSshEnvironment(current.environment);
                      const label = [current.environment, current.name].filter(Boolean).join(' · ');
                      const hint = prod ? ` · ${SSH_COPY.prodBadgeHint}` : '';
                      return (
                        <button
                          type="button"
                          className={styles.capsulePill}
                          data-testid="ssh-current"
                          data-prod={prod || undefined}
                          title={`${SSH_COPY.location(current)}${hint}`}
                          aria-label={`${SSH_COPY.view} · ${SSH_COPY.location(current)}${hint} · ${SSH_COPY.access(current)}`}
                          onClick={() => showServer(conversation.id, current.id, current.name)}
                        >
                          <span className={styles.serverDot} data-connected={!!current.connectionId} />
                          <Icon name="server" size="sm" />
                          <span className={`${styles.capsuleLabel} ${styles.serverName} ellipsis`}>{label}</span>
                        </button>
                      );
                    })()}
                  {(conversation.workspace || conversation.projectId) && (
                    <button
                      type="button"
                      className={styles.capsuleBtn}
                      aria-label={T.changes}
                      aria-pressed={activeKind === 'changes' || activeKind === 'diff'}
                      title={T.changes}
                      onClick={() => openPanel(conversation.id, 'changes')}
                    >
                      <Icon name="layers" size="sm" />
                      {diffCount > 0 && (
                        <span className={styles.capsuleBadge} aria-hidden="true">
                          {diffCount}
                        </span>
                      )}
                    </button>
                  )}
                  <button
                    type="button"
                    className={styles.capsuleBtn}
                    aria-label={D.browse}
                    aria-pressed={activeKind === 'files'}
                    title={D.browse}
                    onClick={() => openPanel(conversation.id, 'files')}
                  >
                    <Icon name="folder" size="sm" />
                  </button>
                  <button
                    type="button"
                    className={styles.capsulePill}
                    aria-label={collabLabel}
                    aria-pressed={activeKind === 'collaboration'}
                    title={collabLabel}
                    onClick={() => openPanel(conversation.id, 'collaboration')}
                  >
                    <Icon name="users" size="sm" />
                    <span className={styles.capsuleLabel}>{T.collaboration}</span>
                    {count > 0 && <span className={styles.capsuleBadge}>{count}</span>}
                  </button>
                  <span className={styles.headerDivider} aria-hidden="true" />
                  <SessionTimerButton key={conversation.id} id={conversation.id} compact />
                  <button
                    type="button"
                    className={styles.capsuleBtn}
                    aria-pressed={!!browser}
                    aria-label={browserLabel}
                    title={browserLabel}
                    onClick={() => openPanel(conversation.id, browser ? null : 'browser')}
                  >
                    <Icon name="browser" size="sm" />
                  </button>
                  {!view.open && (
                    <button
                      type="button"
                      className={styles.capsuleBtn}
                      aria-label={T.new}
                      title={T.new}
                      onClick={() => newWorkspaceTab(conversation.id)}
                    >
                      <Icon name="plus" size="sm" />
                    </button>
                  )}
                </div>
                <span className={styles.headerEdgeDivider} aria-hidden="true" />
                <button
                  type="button"
                  className={styles.headerToggle}
                  aria-label={toggleLabel}
                  aria-pressed={!!view.open}
                  title={toggleLabel}
                  onClick={() => toggleWorkspace(conversation.id)}
                >
                  <Icon name={view.open ? 'chevRight' : 'chevLeft'} size="sm" />
                </button>
              </div>
            </section>
            {parent && <ChildOrigin id={conversation.id} />}
            <SourceBar conversation={conversation} />
            <BrowserActivity id={conversation.id} />
            <div className={styles.stream} data-testid="home-messages">
              <MessageList key={conversation.id} conversation={conversation} />
            </div>
            <div className={styles.pinnedDock}>
              <PinnedTodoBar key={`todo-${conversation.id}`} conversation={conversation} />
              <WaitBar id={conversation.id} />
            </div>
            {composer}
          </div>
          {view.open && <WorkspaceRail key={conversation.id} conversation={conversation} />}
        </div>
      </div>
    </ConversationContinuation>
  );
}

export function HomePage() {
  const projects = useQuery(projectsQuery).data ?? [];
  const conversations = useQuery(conversationsQuery);
  const search = route.useSearch();
  const pendingForm = usePendingForm(AssistantForm.StartTask);
  const form = pendingForm?.seq === search.formSeq ? pendingForm?.values : undefined;
  const browserTest = browserTestScopeSchema.optional().parse(form?.browserTest);
  const formScope = functionalTestScopeSchema.optional().parse(form?.functionalTest);
  const functionalTestAttachmentIds =
    formScope === undefined ? undefined : attachmentIdsSchema.optional().parse(form?.attachmentIds);
  const navigate = route.useNavigate();
  const development = useRef<DevelopmentHandle>(null);
  const changeAssistantProject = (id: string | null) =>
    void navigate({
      search: (s) => ({
        ...s,
        assistant: true,
        conversation: undefined,
        delegation: undefined,
        original: undefined,
        hit: undefined,
        assistantProjectId: id ?? undefined,
      }),
      replace: true,
    });
  const material = useQuery({
    ...attachmentQuery(search.knowledgeMaterial ?? ''),
    enabled: search.knowledgeMaterial !== undefined,
  });
  const origin = material.data?.origin;
  const knowledgeOrigin =
    origin != null && 'kind' in origin && origin.kind === AttachmentSource.KnowledgeAnswer ? origin : undefined;
  const projectId =
    search.knowledgeMaterial === undefined
      ? search.moduleId !== undefined ||
        search.compoundId !== undefined ||
        projects.some((p) => p.id === search.projectId)
        ? search.projectId
        : projects[0]?.id
      : projects.find((project) => project.id === knowledgeOrigin?.projectId)?.id;
  const defaultScope = { target: '/', writes: [], caseAttachmentIds: [] };
  const functionalTest =
    search.compoundId !== undefined
      ? {
          ...(formScope ?? defaultScope),
          compoundSelection: {
            compoundId: search.compoundId,
            fingerprint: search.compoundFingerprint ?? '',
            targetServiceId: search.targetServiceId,
          },
          moduleSelection: undefined,
        }
      : search.moduleId
        ? {
            ...(formScope ?? defaultScope),
            moduleSelection: {
              moduleId: search.moduleId,
              configurationId: search.configurationId,
              fingerprint: search.configurationFingerprint,
            },
            compoundSelection: undefined,
          }
        : formScope;
  const list = conversations.data ?? [];
  const conversation = list.find((c) => c.id === search.conversation);

  // 直达会话时先确定草稿归属。提前挂载首页输入框会让输入在切换到目标会话时丢失。
  if (search.conversation !== undefined && conversation === undefined) {
    if (conversations.isPending || conversations.isFetching)
      return (
        <p className="page hint" role="status">
          {COMMON_COPY.loading}
        </p>
      );
    if (conversations.isError)
      return <ErrorState error={conversations.error} onRetry={() => void conversations.refetch()} />;
    return (
      <div className="page">
        <p role="alert">{ERROR_COPY[ErrorCode.AssistantConversationNotFound]}</p>
        <Link to={ROUTES.home} search={{ assistant: true }} className="btn">
          {C.newConversation}
        </Link>
      </div>
    );
  }

  const composer = (
    <HomeComposer
      // A new prefill in the address (the assistant's open_form, the report card) starts the input over.
      key={`${search.conversation}|${search.workflow}|${search.requirement}|${search.formSeq}|${search.moduleId}|${search.configurationId}|${search.configurationFingerprint}|${search.compoundId}|${search.compoundFingerprint}|${search.targetServiceId}`}
      conversation={conversation}
      projects={projects}
      projectId={projectId ?? ''}
      assistantProjectId={search.assistantProjectId ?? null}
      development={development}
      onAssistantProjectChange={changeAssistantProject}
      onProjectChange={(id) =>
        void navigate({
          search: (s) => ({
            ...s,
            projectId: id,
            moduleId: undefined,
            configurationId: undefined,
            configurationFingerprint: undefined,
            compoundId: undefined,
            compoundFingerprint: undefined,
            targetServiceId: undefined,
          }),
          replace: true,
        })
      }
      initialWorkflowKey={search.workflow}
      initialRequirement={search.requirement}
      initialBrowserTest={browserTest}
      initialFunctionalTest={functionalTest}
      initialFunctionalTestAttachmentIds={functionalTestAttachmentIds}
      knowledgeDraft={
        search.knowledgeMaterial === undefined
          ? undefined
          : {
              attachment: knowledgeOrigin === undefined ? undefined : material.data,
              loading: material.isPending,
              error: material.error,
              retry: () => void material.refetch(),
              dismiss: () => void navigate({ search: (s) => ({ ...s, knowledgeMaterial: undefined }), replace: true }),
            }
      }
      docked={conversation !== undefined}
    />
  );

  if (conversation !== undefined) {
    return (
      <HomeConversation
        key={conversation.id}
        conversation={conversation}
        conversations={list}
        composer={composer}
        development={development}
        onProjectChange={changeAssistantProject}
      />
    );
  }
  return (
    <div className={styles.newChat}>
      {composer}
      {conversations.isError && <ErrorState error={conversations.error} onRetry={() => void conversations.refetch()} />}
    </div>
  );
}
