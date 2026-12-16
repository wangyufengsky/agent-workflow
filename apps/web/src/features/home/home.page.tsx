import {
  type AssistantConversationDTO,
  AssistantForm,
  attachmentIdsSchema,
  browserTestScopeSchema,
  ErrorCode,
  functionalTestScopeSchema,
} from '@aw/shared';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { getRouteApi, Link, useNavigate } from '@tanstack/react-router';
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ROUTE_IDS, ROUTES } from '../../app/routes.ts';
import { SidebarToggle } from '../../app/shell/sidebar-toggle.tsx';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { IconButton } from '../../components/icon-button.tsx';
import { DEV_COPY as D } from '../../copy/assistant-workbench.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { ERROR_COPY } from '../../copy/errors.ts';
import { HOME_COPY as C } from '../../copy/home.ts';
import { WORKBENCH_COPY } from '../../copy/workbench.ts';
import { TABS_COPY as T } from '../../copy/workspace-tabs.ts';
import { usePendingForm, useUiStore } from '../../state/ui.store.ts';
import { conversationsQuery } from '../assistant/assistant.queries.ts';
import { BrowserActivity } from '../assistant/browser-activity.tsx';
import { collaborationsQuery } from '../assistant/collaboration.queries.ts';
import { rulesQuery, sessionsQuery } from '../assistant/continuity.queries.ts';
import { ConversationContinuation } from '../assistant/conversation-continuation.tsx';
import { ConversationMenu } from '../assistant/conversation-menu.tsx';
import { ConversationProjectSelect } from '../assistant/conversation-project-select.tsx';
import { DevelopmentControls, type DevelopmentHandle } from '../assistant/development-controls.tsx';
import { ExchangeWait } from '../assistant/exchange-wait.tsx';
import { MessageList } from '../assistant/message-list.tsx';
import { useWide } from '../assistant/pane.tsx';
import { SourceBar } from '../assistant/source-bar.tsx';
import rail from '../assistant/workspace.module.css';
import { WorkspaceRail } from '../assistant/workspace-layout.tsx';
import {
  currentTab,
  newWorkspaceTab,
  openPanel,
  restoreWorkspace,
  toggleWorkspace,
  useWorkbench,
} from '../assistant/workspace-state.ts';
import { attachmentQuery } from '../attachments/attachments.api.ts';
import { projectsQuery } from '../projects/projects.queries.ts';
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
  const count =
    (useQuery(collaborationsQuery(conversation.id)).data?.items.length ?? 0) +
    (useInfiniteQuery(sessionsQuery(conversation.id)).data?.pages[0]?.total ?? 0);
  const rules = useInfiniteQuery(rulesQuery(conversation.id));
  const tab = view.open ? currentTab(view) : undefined;
  const browser = tab?.kind === 'browser';
  const wide = useWide(1040);
  // 窗口刚变宽或变窄时，媒体查询的 change 可能晚于快捷键。按这次聚焦请求重新读取宽度，
  // 同一次提交就让输入区可聚焦，绘制前只收起会遮住它的工作台。
  const focus = useUiStore((s) => s.homeInputFocus);
  const [handled, setHandled] = useState(focus);
  const returning = focus !== handled;
  const overlay = Boolean(tab && (!wide || view.expanded));
  const covered = overlay && !returning;
  useLayoutEffect(() => {
    if (!returning) return;
    if (overlay) openPanel(conversation.id, null);
    setHandled(focus);
  }, [conversation.id, focus, returning, overlay]);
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
          <div className={styles.conversationMain} inert={covered}>
            <section className={styles.header} data-window-bar aria-label={T.toolbar}>
              <SidebarToggle />
              <div className={styles.name}>
                <ConversationMenu home conversations={conversations} active={conversation} onSelect={select} />
              </div>
              <div className={styles.project}>
                <ConversationProjectSelect
                  value={conversation.projectId}
                  projects={projects ?? []}
                  onChange={onProjectChange}
                />
              </div>
              <DevelopmentControls ref={development} conversation={conversation} placement="header" />
              <Button
                icon="users"
                size="sm"
                variant="ghost"
                aria-pressed={!!view.open && currentTab(view)?.kind === 'collaboration'}
                onClick={() => openPanel(conversation.id, 'collaboration')}
              >
                {T.collaboration}
                {count ? ` ${count}` : ''}
              </Button>
              {!!rules.data?.pages[0]?.items.length && (
                <IconButton label={T.rules} icon="clock" onClick={() => openPanel(conversation.id, 'rules')} />
              )}
              <IconButton icon="folder" label={D.browse} onClick={() => openPanel(conversation.id, 'files')} />
              {conversation.workspace && (
                <IconButton icon="layers" label={T.changes} onClick={() => openPanel(conversation.id, 'changes')} />
              )}
              <IconButton
                icon="browser"
                aria-pressed={!!browser}
                label={browser ? WORKBENCH_COPY.closeBrowser : WORKBENCH_COPY.splitBrowser}
                onClick={() => openPanel(conversation.id, browser ? null : 'browser')}
              />
              {!view.open && <IconButton icon="plus" label={T.new} onClick={() => newWorkspaceTab(conversation.id)} />}
              <IconButton
                icon={view.open ? 'chevRight' : 'chevLeft'}
                label={view.open ? D.close : T.open}
                onClick={() => toggleWorkspace(conversation.id)}
              />
            </section>
            <SourceBar conversation={conversation} />
            <BrowserActivity id={conversation.id} />
            <div className={styles.stream} data-testid="home-messages">
              <MessageList key={conversation.id} conversation={conversation} />
            </div>
            <ExchangeWait id={conversation.id} compact />
            {composer}
          </div>
          {view.open && <WorkspaceRail key={conversation.id} conversation={conversation} covering={covered} />}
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
  const knowledgeOrigin = origin != null && 'kind' in origin ? origin : undefined;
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
