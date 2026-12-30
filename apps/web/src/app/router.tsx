import {
  COMPANION_PATH,
  ErrorCode,
  gitImpactTargetKindSchema,
  sourceReviewTabSchema,
  taskDisplayGroupSchema,
} from '@aw/shared';
import { type QueryClient, useQuery } from '@tanstack/react-query';
import {
  createRootRouteWithContext,
  createRoute,
  createRouter,
  Link,
  lazyRouteComponent,
  Navigate,
  Outlet,
  type RouteComponent,
  redirect,
} from '@tanstack/react-router';
import { lazy, Suspense, useEffect } from 'react';
import { z } from 'zod';
import { ApiError } from '../api/client.ts';
import { useServerEvents } from '../api/server-events.ts';
import { ErrorState } from '../components/error-state.tsx';
import { ToastHost } from '../components/toast.tsx';
import { COMMON_COPY } from '../copy/common.ts';
import { conversationsQuery } from '../features/assistant/assistant.queries.ts';
import { BrowserSurface } from '../features/assistant/browser-surface.tsx';
import { delegationsQuery } from '../features/assistant/collaboration.queries.ts';
import { locateMessage } from '../features/assistant/reading-position.ts';
import { openWorkspaceTab } from '../features/assistant/workspace-state.ts';
import { CompanionNoticeHost } from '../features/companion/companion-notice.tsx';
import { useCompanionSync } from '../features/companion/use-companion-sync.ts';
import { designPagesQuery, designQuery } from '../features/designs/designs.queries.ts';
import { DETAIL_TABS, GIT_VIEWS } from '../features/git/git-search.ts';
import { HomePage } from '../features/home/home.page.tsx';
import { insightsSearchSchema } from '../features/insights/insights-search.ts';
import { KnowledgeConversationPage, KnowledgeWelcomePage } from '../features/knowledge/knowledge.page.tsx';
import { newDeckSearchSchema } from '../features/ppt/ppt-search.ts';
import { projectsQuery } from '../features/projects/projects.queries.ts';
import { settingsQuery, useSettings } from '../features/settings/settings.queries.ts';
import { NodeTab } from '../features/task-detail/node-tab.ts';
import { TaskPage } from '../features/task-detail/task.page.tsx';
import { teamSearchSchema } from '../features/team/team-search.ts';
import { useAppliedTheme } from '../theme/use-applied-theme.ts';
import { ROUTES } from './routes.ts';
import { AppShell } from './shell/app-shell.tsx';

// Secondary feature pages are code-split by route so the initial renderer bundle stays small.
const BatchPage = lazyRouteComponent(() => import('../features/batches/batch.page.tsx'), 'BatchPage');
const BatchesPage = lazyRouteComponent(() => import('../features/batches/batches.page.tsx'), 'BatchesPage');
const NewBatchPage = lazyRouteComponent(() => import('../features/batches/new-batch.page.tsx'), 'NewBatchPage');
const CompanionPage = lazyRouteComponent(() => import('../features/companion/companion.page.tsx'), 'CompanionPage');
const DatabasesPage = lazyRouteComponent(() => import('../features/databases/databases.page.tsx'), 'DatabasesPage');
const DesignNewPage = lazyRouteComponent(() => import('../features/designs/design-new.page.tsx'), 'DesignNewPage');
const DesignWorkbenchPage = lazyRouteComponent(
  () => import('../features/designs/design-workbench.page.tsx'),
  'DesignWorkbenchPage',
);
const DesignsListPage = lazyRouteComponent(
  () => import('../features/designs/designs-list.page.tsx'),
  'DesignsListPage',
);
const ComponentGalleryPage = lazyRouteComponent(
  () => import('../features/dev/component-gallery.page.tsx'),
  'ComponentGalleryPage',
);
const GitConsolePage = lazyRouteComponent(() => import('../features/git/git-console.page.tsx'), 'GitConsolePage');
const LazyGitReviewRedirect = lazy(() =>
  import('../features/git/git-console.page.tsx').then((m) => ({ default: m.GitReviewRedirect })),
);
const GitProjectPage = lazyRouteComponent(() => import('../features/git/git-project.page.tsx'), 'GitProjectPage');
const InboxPage = lazyRouteComponent(() => import('../features/inbox/inbox.page.tsx'), 'InboxPage');
const InitiativePage = lazyRouteComponent(
  () => import('../features/initiatives/initiative.page.tsx'),
  'InitiativePage',
);
const InitiativeTemplateEditorPage = lazyRouteComponent(
  () => import('../features/initiatives/initiative-template-editor.page.tsx'),
  'InitiativeTemplateEditorPage',
);
const NewInitiativeTemplatePage = lazyRouteComponent(
  () => import('../features/initiatives/initiative-template-editor.page.tsx'),
  'NewInitiativeTemplatePage',
);
const InitiativeTemplatesPage = lazyRouteComponent(
  () => import('../features/initiatives/initiative-templates.page.tsx'),
  'InitiativeTemplatesPage',
);
const InitiativesPage = lazyRouteComponent(
  () => import('../features/initiatives/initiatives.page.tsx'),
  'InitiativesPage',
);
const InsightsPage = lazyRouteComponent(() => import('../features/insights/insights.page.tsx'), 'InsightsPage');
const KnowledgeHistoryPage = lazyRouteComponent(
  () => import('../features/knowledge/knowledge-history.page.tsx'),
  'KnowledgeHistoryPage',
);
const MemoryPage = lazyRouteComponent(() => import('../features/assistant/memory-page.tsx'), 'MemoryPage');
const WorkbenchPage = lazyRouteComponent(() => import('../features/workbench/workbench-page.tsx'), 'WorkbenchPage');
const NodePage = lazyRouteComponent(() => import('../features/node-detail/node.page.tsx'), 'NodePage');
const EnvironmentPage = lazyRouteComponent(
  () => import('../features/onboarding/onboarding.page.tsx'),
  'EnvironmentPage',
);
const OnboardingPage = lazyRouteComponent(() => import('../features/onboarding/onboarding.page.tsx'), 'OnboardingPage');
const PptDeckPage = lazyRouteComponent(() => import('../features/ppt/ppt-deck.page.tsx'), 'PptDeckPage');
const PptListPage = lazyRouteComponent(() => import('../features/ppt/ppt-list.page.tsx'), 'PptListPage');
const LazyPptNewPage = lazy(() => import('../features/ppt/ppt-new.page.tsx').then((m) => ({ default: m.PptNewPage })));
const PptPlayPage = lazyRouteComponent(() => import('../features/ppt/ppt-play.page.tsx'), 'PptPlayPage');
const PptPrintPage = lazyRouteComponent(() => import('../features/ppt/ppt-print.page.tsx'), 'PptPrintPage');
const ProjectDetailPage = lazyRouteComponent(
  () => import('../features/projects/project-detail.page.tsx'),
  'ProjectDetailPage',
);
const ProjectsPage = lazyRouteComponent(() => import('../features/projects/projects.page.tsx'), 'ProjectsPage');
const RolesPage = lazyRouteComponent(() => import('../features/roles/roles.page.tsx'), 'RolesPage');
const RuntimePage = lazyRouteComponent(() => import('../features/runtime/runtime.page.tsx'), 'RuntimePage');
const EditSchedulePage = lazyRouteComponent(
  () => import('../features/schedules/edit-schedule.page.tsx'),
  'EditSchedulePage',
);
const NewSchedulePage = lazyRouteComponent(
  () => import('../features/schedules/new-schedule.page.tsx'),
  'NewSchedulePage',
);
const SchedulePage = lazyRouteComponent(() => import('../features/schedules/schedule.page.tsx'), 'SchedulePage');
const SchedulesPage = lazyRouteComponent(() => import('../features/schedules/schedules.page.tsx'), 'SchedulesPage');
const SettingsPage = lazyRouteComponent(() => import('../features/settings/settings.page.tsx'), 'SettingsPage');
const SkillLibraryPage = lazyRouteComponent(() => import('../features/skills/skill-library.tsx'), 'SkillLibraryPage');
const TasksPage = lazyRouteComponent(() => import('../features/tasks/tasks.page.tsx'), 'TasksPage');
const TeamMemberPage = lazyRouteComponent(() => import('../features/team/member.page.tsx'), 'TeamMemberPage');
const TeamIndexPage = lazyRouteComponent(() => import('../features/team/team.page.tsx'), 'TeamIndexPage');
const TeamPage = lazyRouteComponent(() => import('../features/team/team.page.tsx'), 'TeamPage');
const ToolsPage = lazyRouteComponent(() => import('../features/tools/tools.page.tsx'), 'ToolsPage');
const NewWorkflowFromPlanPage = lazyRouteComponent(
  () => import('../features/workflows/workflow-editor.page.tsx'),
  'NewWorkflowFromPlanPage',
);
const WorkflowEditorPage = lazyRouteComponent(
  () => import('../features/workflows/workflow-editor.page.tsx'),
  'WorkflowEditorPage',
);
const WorkflowsPage = lazyRouteComponent(() => import('../features/workflows/workflows.page.tsx'), 'WorkflowsPage');

export type RouterContext = { queryClient: QueryClient };

function Root() {
  const settings = useSettings();
  const theme = useAppliedTheme(settings['ui.theme']);
  const intro = settings['ui.introAnimation'];
  // The next start shows its window and opening animation before the backend is up (28 §5.3).
  useEffect(() => {
    window.aw?.setLaunchPreferences({ theme, intro });
  }, [theme, intro]);
  useServerEvents();
  const companionError = useCompanionSync();
  return (
    <>
      {companionError !== null && <ErrorState error={companionError} />}
      <Outlet />
      <ToastHost />
      <CompanionNoticeHost />
    </>
  );
}

const rootRoute = createRootRouteWithContext<RouterContext>()({
  // Wait for the saved theme before rendering the shell.
  loader: ({ context }) => context.queryClient.ensureQueryData(settingsQuery),
  component: Root,
  errorComponent: ({ error, reset }) => (
    <div className="page narrow">
      <ErrorState error={error} onRetry={reset} />
      <Link className="btn" to={ROUTES.home} search={{}}>
        {COMMON_COPY.returnHome}
      </Link>
    </div>
  ),
});

/** First run only: once a project exists the checks live inside the shell (14 §3.1). */
const onboardingRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: ROUTES.onboarding,
  component: OnboardingPage,
  beforeLoad: async ({ context }) => {
    const projects = await context.queryClient.ensureQueryData(projectsQuery);
    if (projects.length > 0) throw redirect({ to: ROUTES.environment });
  },
});

async function canReadRetainedDesign(client: QueryClient, pathname: string): Promise<boolean> {
  const path = pathname.replace(/\/$/u, '');
  if (path === ROUTES.designs) {
    const list = await client.fetchInfiniteQuery(designPagesQuery({}));
    return list.pages.some((page) => page.items.length > 0);
  }
  const prefix = `${ROUTES.designs}/`;
  if (!path.startsWith(prefix) || path === ROUTES.designNew) return false;
  const designId = path.slice(prefix.length);
  if (designId.includes('/')) return false;
  try {
    await client.fetchQuery(designQuery(designId));
    return true;
  } catch (error) {
    if (error instanceof ApiError && error.code === ErrorCode.DesignNotFound) return false;
    throw error;
  }
}

/** 首次使用进入引导。最后一个项目移除后，仍可从设计列表与工作台访问保留设计（44 §2.3）。 */
const shellRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: '_shell',
  component: AppShell,
  beforeLoad: async ({ context, location, cause }) => {
    const projects = await context.queryClient.ensureQueryData(projectsQuery);
    const search: Record<string, unknown> = location.search;
    const standalone =
      location.pathname === ROUTES.browser ||
      location.pathname === ROUTES.settings ||
      location.pathname === ROUTES.servers ||
      location.pathname === ROUTES.skills ||
      (location.pathname === ROUTES.home &&
        (search.assistant === true ||
          typeof search.conversation === 'string' ||
          (cause === 'stay' && search.workflow === undefined)));
    if (
      projects.length === 0 &&
      !standalone &&
      !(await canReadRetainedDesign(context.queryClient, location.pathname))
    ) {
      throw redirect({ to: ROUTES.onboarding });
    }
  },
});

const page = <P extends string>(path: P, component: RouteComponent) =>
  createRoute({ getParentRoute: () => shellRoute, path, component });
// 存为组合模板 opens it with the initiative (`?initiative=`), 复制 with the template copied (`?copy=`).
const initiativeTemplateNewRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: ROUTES.initiativeTemplateNew,
  validateSearch: z.object({ copy: z.string().optional(), initiative: z.string().optional() }),
  component: NewInitiativeTemplatePage,
});
const workflowNewRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: ROUTES.workflowNew,
  validateSearch: z.object({ task: z.string(), version: z.coerce.number().int().min(1) }),
  component: NewWorkflowFromPlanPage,
});
const serversRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: ROUTES.servers,
  component: lazyRouteComponent(() => import('../features/ssh/servers.page.tsx'), 'ServersPage'),
  validateSearch: z.object({ serverId: z.string().optional(), conversation: z.string().optional() }),
});
const databasesRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: ROUTES.databases,
  component: DatabasesPage,
  validateSearch: z.object({ projectId: z.string().optional() }),
});
const projectsRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: ROUTES.projects,
  // `?add=true` opens the add-project dialog (command palette「添加项目」).
  validateSearch: z.object({ add: z.boolean().optional() }),
  component: ProjectsPage,
});
const runtimeRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: ROUTES.runtime,
  // `?attempt=<id>` shows a debug attempt started from this page (development builds, M2-09).
  validateSearch: z.object({ attempt: z.string().optional() }),
  component: RuntimePage,
});
const homeRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: ROUTES.home,
  // The project to start a task in; kept in the URL so a reload or link keeps it. A workflow key and requirement
  // put the input in「开始任务」mode prefilled (the report card's「据此修复」); a conversation shows it on the page
  // (28 §2.1).
  validateSearch: z.object({
    conversation: z.string().optional(),
    delegation: z.string().optional(),
    original: z.boolean().optional(),
    hit: z.string().optional(),
    assistant: z.boolean().optional(),
    assistantProjectId: z.string().optional(),
    moduleId: z.string().optional(),
    configurationId: z.string().optional(),
    configurationFingerprint: z.string().optional(),
    compoundId: z.string().optional(),
    compoundFingerprint: z.string().optional(),
    targetServiceId: z.string().optional(),
    projectId: z.string().optional(),
    workflow: z.string().optional(),
    requirement: z.string().optional(),
    knowledgeMaterial: z.string().optional(),
    formSeq: z.number().int().positive().optional(),
  }),
  beforeLoad: ({ search, preload }) => {
    if (!preload && search.original && search.conversation && search.hit)
      locateMessage(search.conversation, search.hit);
  },
  component: HomeEntry,
});

// 会话首读、加载失败及重试仍由首页展示。只处理直属委派，父会话也可能受另一会话委派。
function HomeEntry() {
  const search = homeRoute.useSearch();
  const { conversation, delegation, original, hit } = search;
  const chats = useQuery(conversationsQuery).data;
  const child = conversation && !original ? chats?.find((c) => c.id === (delegation ?? conversation)) : undefined;
  const parent = child?.delegationParentId;
  const available = parent && chats?.some((c) => c.id === parent);
  const selected = available && delegation && parent === conversation;
  const jobs = useQuery({ ...delegationsQuery(parent ?? ''), enabled: !!selected });
  const job = selected ? jobs.data?.items.find((item) => item.childId === delegation) : undefined;
  const id = job?.id;
  const title = job?.goal;
  useEffect(() => {
    if (parent && id && title) openWorkspaceTab(parent, { kind: 'delegation', id, title });
  }, [parent, id, title]);
  if (child && parent && !delegation && available)
    return <Navigate to={ROUTES.home} replace search={{ ...search, conversation: parent, delegation: child.id }} />;
  if (selected && jobs.isError) return <ErrorState error={jobs.error} onRetry={() => void jobs.refetch()} />;
  if (delegation && parent === conversation && parent && (!available || (jobs.isSuccess && !jobs.isFetching && !job)))
    return <Navigate to={ROUTES.home} replace search={{ conversation: delegation, original: true, hit }} />;
  return <HomePage />;
}
const tasksRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: ROUTES.tasks,
  // `archived` lists only archived tasks (D219), in place of a display group.
  validateSearch: z.object({
    projectId: z.string().optional(),
    displayGroup: taskDisplayGroupSchema.optional(),
    archived: z.boolean().optional(),
  }),
  component: TasksPage,
});
const taskRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: ROUTES.task,
  // `node` 选中流程步骤，`open` 打开步骤详情的 `tab`，`details` 开启该任务的详细视图。
  // `requirement` 定位验收项；`requirementRevision` 指向历史清单；`delivery` 打开交付改动。
  validateSearch: z.object({
    node: z.string().optional(),
    open: z.boolean().optional(),
    tab: z.enum(NodeTab).optional(),
    details: z.boolean().optional(),
    requirement: z.uuid().optional(),
    requirementRevision: z.uuid().optional(),
    delivery: z.boolean().optional(),
    artifactVersion: z.uuid().optional(),
    testRun: z.string().max(160).optional(),
    testExecution: z.string().max(160).optional(),
    testReport: z.int().positive().optional(),
    // The preview tab (29 §8.1); the progress tab without it.
    view: z.enum(['preview', 'progress', 'result']).optional(),
  }),
  component: TaskPage,
});
const nodeRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: ROUTES.node,
  // `?attempt=<id>` shows one attempt; the latest by default (M5-04).
  validateSearch: z.object({
    attempt: z.string().optional(),
    question: z.string().optional(),
    details: z.boolean().optional(),
  }),
  component: NodePage,
});
// Batches (20): a new batch keeps the project and workflow it was opened for (the home page's「批量」).
const batchNewRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: ROUTES.batchNew,
  validateSearch: z.object({ projectId: z.string().optional(), workflow: z.string().optional() }),
  component: NewBatchPage,
});
// Scheduled tasks (22): a new schedule keeps the project and workflow it was opened for (the home page's「定时」).
const scheduleNewRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: ROUTES.scheduleNew,
  validateSearch: z.object({ projectId: z.string().optional(), workflow: z.string().optional() }),
  component: NewSchedulePage,
});
const gitRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: ROUTES.git,
  component: GitConsolePage,
});
const gitProjectRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: ROUTES.gitProject,
  // The view and what it shows (27 §6.2): a ref's log with its filters, one commit (the parent it is compared with,
  // its tab, the file and line open in its diff), a directory or file of the tree, or one review.
  validateSearch: z.object({
    view: z.enum(GIT_VIEWS).optional(),
    ref: z.string().optional(),
    author: z.string().optional(),
    q: z.string().optional(),
    sha: z.string().optional(),
    parent: z.number().int().min(1).optional(),
    tab: z.enum(DETAIL_TABS).optional(),
    path: z.string().optional(),
    line: z.number().int().min(1).optional(),
    side: z.enum(['new', 'old']).optional(),
    file: z.boolean().optional(),
    review: z.string().optional(),
    reportTab: sourceReviewTabSchema.optional(),
  }),
  component: GitProjectPage,
});
const gitReviewRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: ROUTES.gitReview,
  validateSearch: z.object({ reportTab: sourceReviewTabSchema.optional(), findingId: z.string().optional() }),
  component: function GitReviewRoute() {
    const { reviewId } = gitReviewRoute.useParams();
    return (
      <Suspense fallback={null}>
        <LazyGitReviewRedirect reviewId={reviewId} />
      </Suspense>
    );
  },
});
// Knowledge Q&A (18 §2): the first screen keeps the chosen project in the address; a conversation keeps the open
// citation (`turn` + `cite`) and local details (`details`); the history keeps its filters.
const knowledgeRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: ROUTES.knowledge,
  validateSearch: z.object({ projectId: z.string().optional() }),
  component: KnowledgeWelcomePage,
});
const knowledgeConversationRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: ROUTES.knowledgeConversation,
  validateSearch: z.object({
    turn: z.string().optional(),
    cite: z.number().int().min(1).optional(),
    details: z.boolean().optional(),
  }),
  component: KnowledgeConversationPage,
});
const knowledgeHistoryRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: ROUTES.knowledgeHistory,
  validateSearch: z.object({ q: z.string().optional(), projectId: z.string().optional() }),
  component: KnowledgeHistoryPage,
});
// Quality and usage (19 §3): the period and the metric drilled into stay in the address.
const insightsRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: ROUTES.insights,
  validateSearch: insightsSearchSchema,
  component: InsightsPage,
});
// The team page (33 §5.1): the branch, period and buckets stay in the address, on the member page too.
const teamIndexRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: ROUTES.teamIndex,
  component: TeamIndexPage,
});
const teamRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: ROUTES.team,
  validateSearch: teamSearchSchema,
  component: TeamPage,
});
const teamMemberRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: ROUTES.teamMember,
  validateSearch: teamSearchSchema,
  component: TeamMemberPage,
});
const designsRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: ROUTES.designs,
  validateSearch: z.object({ projectId: z.string().optional(), tab: z.literal('templates').optional() }),
  component: DesignsListPage,
});
const designNewRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: ROUTES.designNew,
  validateSearch: z.object({ projectId: z.string().optional(), template: z.string().optional() }),
  component: DesignNewPage,
});
const designWorkbenchRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: ROUTES.designWorkbench,
  validateSearch: z.object({
    model: z
      .string()
      .regex(/^(?:[^/]+\/.+)?$/)
      .optional(),
    catalog: z.boolean().optional(),
    targetKind: gitImpactTargetKindSchema.optional(),
    targetId: z.string().optional(),
  }),
  component: DesignWorkbenchPage,
});

// PPT (23 §2): a new PPT keeps the material it was opened with (「做成 PPT」); the workspace keeps the selected page
// and local details. The show and the print view are full pages outside the sidebar.
const pptNewRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: ROUTES.pptNew,
  validateSearch: newDeckSearchSchema,
  remountDeps: ({ search }) => search,
  component: function PptNewRoute() {
    return (
      <Suspense fallback={null}>
        <LazyPptNewPage search={pptNewRoute.useSearch()} />
      </Suspense>
    );
  },
});
const deckNewRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: ROUTES.deckNew,
  validateSearch: newDeckSearchSchema,
  remountDeps: ({ search }) => search,
  component: function DeckNewRoute() {
    return (
      <Suspense fallback={null}>
        <LazyPptNewPage search={deckNewRoute.useSearch()} />
      </Suspense>
    );
  },
});
const pptDeckRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: ROUTES.pptDeck,
  validateSearch: z.object({ slide: z.string().optional(), details: z.boolean().optional() }),
  component: PptDeckPage,
});
const pptPlayRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: ROUTES.pptPlay,
  validateSearch: z.object({ slide: z.string().optional() }),
  component: PptPlayPage,
});
const pptPrintRoute = createRoute({ getParentRoute: () => rootRoute, path: ROUTES.pptPrint, component: PptPrintPage });
const projectRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: ROUTES.project,
  component: ProjectDetailPage,
});

const assistantMemoryRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: ROUTES.assistantMemory,
  validateSearch: z.object({
    id: z.string().optional(),
    tab: z.enum(['memories', 'candidates']).optional(),
  }),
  remountDeps: ({ search }) => search,
  component: MemoryPage,
});
const companionRoute = createRoute({ getParentRoute: () => rootRoute, path: COMPANION_PATH, component: CompanionPage });

const batchRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: ROUTES.batch,
  validateSearch: z.object({ taskId: z.string().optional() }),
  component: BatchPage,
});
const initiativeRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: ROUTES.initiative,
  validateSearch: z.object({ itemId: z.string().optional() }),
  component: InitiativePage,
});
const scheduleRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: ROUTES.schedule,
  validateSearch: z.object({ runId: z.string().optional() }),
  component: SchedulePage,
});
const routeTree = rootRoute.addChildren([
  companionRoute,
  onboardingRoute,
  pptPlayRoute,
  pptPrintRoute,
  shellRoute.addChildren([
    homeRoute,
    page(ROUTES.workbench, WorkbenchPage),
    tasksRoute,
    taskRoute,
    nodeRoute,
    page(ROUTES.batches, BatchesPage),
    batchNewRoute,
    batchRoute,
    page(ROUTES.initiatives, InitiativesPage),
    initiativeRoute,
    page(ROUTES.schedules, SchedulesPage),
    scheduleNewRoute,
    scheduleRoute,
    page(ROUTES.scheduleEdit, EditSchedulePage),
    page(ROUTES.inbox, InboxPage),
    projectsRoute,
    projectRoute,
    knowledgeRoute,
    knowledgeHistoryRoute,
    knowledgeConversationRoute,
    insightsRoute,
    teamIndexRoute,
    teamRoute,
    teamMemberRoute,
    designsRoute,
    designNewRoute,
    designWorkbenchRoute,
    page(ROUTES.ppt, PptListPage),
    pptNewRoute,
    deckNewRoute,
    pptDeckRoute,
    assistantMemoryRoute,
    page(ROUTES.skills, SkillLibraryPage),
    page(ROUTES.browser, () => <BrowserSurface />),
    page(ROUTES.settings, SettingsPage),
    page(ROUTES.environment, EnvironmentPage),
    gitRoute,
    gitReviewRoute,
    gitProjectRoute,
    page(ROUTES.workflows, WorkflowsPage),
    workflowNewRoute,
    page(ROUTES.workflow, WorkflowEditorPage),
    page(ROUTES.initiativeTemplates, InitiativeTemplatesPage),
    initiativeTemplateNewRoute,
    page(ROUTES.initiativeTemplate, InitiativeTemplateEditorPage),
    page(ROUTES.roles, RolesPage),
    serversRoute,
    databasesRoute,
    page(ROUTES.tools, ToolsPage),
    runtimeRoute,
  ]),
  ...(import.meta.env.DEV
    ? [createRoute({ getParentRoute: () => rootRoute, path: ROUTES.devComponents, component: ComponentGalleryPage })]
    : []),
]);

export function createAppRouter(queryClient: QueryClient) {
  return createRouter({ routeTree, context: { queryClient }, defaultPreloadStaleTime: 0 });
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof createAppRouter>;
  }
}
