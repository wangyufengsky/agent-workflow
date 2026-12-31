import { randomBytes } from 'node:crypto';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import {
  BUILTIN_INITIATIVE_TEMPLATES,
  BuiltinRoleKey,
  loadBuiltinDesignTemplates,
  loadBuiltinRoles,
  loadBuiltinWorkflows,
  loadPrompts,
} from '@aw/builtin';
import {
  AppError,
  AttemptKind,
  DB_QUERY_TIMEOUT_MS,
  type DbType,
  DEVELOPMENT_AGENT_NAME,
  ErrorCode,
  getAssistantContextOp,
  getAttemptContextOp,
  isDesignAttemptKind,
  MCP_ASSISTANT_PATH,
  MCP_EXEC_PATH,
  MCP_TOOL_TIMEOUT_MS,
  type McpToolInfo,
  type McpToolName,
  type ModelEffort,
  modelEfforts,
  OPENCODE_ASSISTANT_AGENT,
  OpencodeIssue,
  RuntimeStatus,
  ServerEventType,
} from '@aw/shared';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyBaseLogger, type FastifyInstance, LogController } from 'fastify';
import type { DestinationStream } from 'pino';
import { type Clock, systemClock } from './core/clock.ts';
import type { AppConfig } from './core/config.ts';
import { DATABASE_FILE, openDatabase } from './core/db/database.ts';
import { createUnitOfWork } from './core/db/unit-of-work.ts';
import { createEventBus, type EventBus } from './core/event-bus.ts';
import { registerTokenAuth } from './core/http/auth.ts';
import { registerErrorHandling } from './core/http/errors.ts';
import { createLogger, type Logger } from './core/logger.ts';
import { implement, mountOperations, type OperationImpl } from './core/operations/operations.ts';
import { host } from './core/platform.ts';
import { registerSseHub } from './core/sse/sse-hub.ts';
import { applyStartupEnvironment, scopedStartupEnvironment } from './core/startup-environment.ts';
import { createAcceptanceModule } from './modules/acceptance/index.ts';
import { type AssistantService, createAssistantModule, createBrowserActivity } from './modules/assistant/index.ts';
import { type AttachmentsService, createAttachmentsModule } from './modules/attachments/index.ts';
import { type AttemptsService, createAttemptsModule } from './modules/attempts/index.ts';
import { createBatchesModule } from './modules/batches/index.ts';
import {
  type BrowserHost,
  type BrowserService,
  createBrowserModule,
  runBrowserCase,
  unavailableBrowserHost,
} from './modules/browser/index.ts';
import {
  type CredentialCipher,
  type CredentialsService,
  createCredentialsModule,
  unavailableCipher,
} from './modules/credentials/index.ts';
import { createDatabaseInvestigations, type DatabaseInvestigations } from './modules/database-investigations/index.ts';
import { createDatabasesModule, createDbDrivers, type DbDriver } from './modules/databases/index.ts';
import { createDebugModule } from './modules/debug/index.ts';
import { createDecksModule, type DecksService, type DeckTemplatesService } from './modules/decks/index.ts';
import { createDeliveryModule } from './modules/delivery/index.ts';
import {
  createDesignsModule,
  createDesignsRepo,
  createReadyDesignKnowledgeReader,
  createReviewKnowledgeReader,
  type DesignsService,
  renderBreakdownDesignSummary,
  renderProjectDesignCatalog,
  syncBuiltinDesignTemplates,
} from './modules/designs/index.ts';
import { createDocumentProcessor } from './modules/document-processor/index.ts';
import { createExcelScripts } from './modules/excel/index.ts';
import { createFunctionalTestsModule, type FunctionalTestsService } from './modules/functional-tests/index.ts';
import {
  createRepoLocks,
  locateOpencodeShell,
  type ResolveCheckout,
  trialCheckoutMatcher,
} from './modules/git/index.ts';
import { createGitReviewsModule } from './modules/git-reviews/index.ts';
import { createHostingModule, type HostingEndpoints, PUBLIC_HOSTING } from './modules/hosting/index.ts';
import { createImageAnalysis } from './modules/image-analysis/index.ts';
import { createInboxModule, type InboxService } from './modules/inbox/index.ts';
import { createInitiativesModule, type InitiativesService } from './modules/initiatives/index.ts';
import { createInsightsModule } from './modules/insights/index.ts';
import {
  createKnowledgeModule,
  type KnowledgeService,
  readKnowledgePermissionPolicy,
} from './modules/knowledge/index.ts';
import { createMcpModule } from './modules/mcp/index.ts';
import { createMcpServersModule, type McpServersService } from './modules/mcp-servers/index.ts';
import { createModelSlotsModule } from './modules/model-slots/index.ts';
import { createNetworkModule, validateNetworkSettings } from './modules/network/index.ts';
import { createNodesModule, type NodesService } from './modules/nodes/index.ts';
import { createOffice } from './modules/office/index.ts';
import {
  createBudgetSnapshots,
  createContextCompactions,
  createContextInspector,
  createContextToolMeter,
  createLocalPlugin,
  createOpencodeRuntime,
  createRuntimeClient,
  createSessionDispatcher,
  type OpencodeClient,
  OpencodeEventType,
  type OpencodeRuntime,
  opencodeLaunchEnv,
  registerContextRoutes,
} from './modules/opencode/index.ts';
import { createPermissionReviewer, type ReadonlyPermissionPolicy } from './modules/permissions/index.ts';
import { createPlansModule } from './modules/plans/index.ts';
import { createPreviewsModule, type PreviewsService } from './modules/previews/index.ts';
import { createProjectModules, runIdeaAcceptance } from './modules/project-modules/index.ts';
import { createProjectsModule } from './modules/projects/index.ts';
import { projectRuntimeOperations } from './modules/projects/projects.runtime-operations.ts';
import { createProjectRuntimeService } from './modules/projects/projects.runtime-service.ts';
import { createRepositoryModule } from './modules/repository/index.ts';
import { createRequirementsModule } from './modules/requirements/index.ts';
import { createRolesModule, type RolesService } from './modules/roles/index.ts';
import { createScheduler } from './modules/scheduler/index.ts';
import { createSchedulesModule, type SchedulesService } from './modules/schedules/index.ts';
import { createSearchModule, type SearchService } from './modules/search/index.ts';
import { createOpencodePreferences, createSettingsModule } from './modules/settings/index.ts';
import { createSkillsModule } from './modules/skills/index.ts';
import { createSshModule, type SshService } from './modules/ssh/index.ts';
import { createStartupEnvironmentModule, type StartupEnvironmentService } from './modules/startup-environment/index.ts';
import { createStorageModule } from './modules/storage/index.ts';
import { createSystemModule } from './modules/system/index.ts';
import {
  createTasksModule,
  createTestFollowups,
  findTestRerunOrigin,
  readTaskCheckouts,
  readTaskPermissionPolicy,
  readTaskSkills,
  replayScenarios,
  runComparisonReplay,
  runPerformanceOptimization,
  type TasksService,
} from './modules/tasks/index.ts';
import { createTeamModule } from './modules/team/index.ts';
import { createWorkbenchAiRunner, createWorkbenchModule, type WorkbenchService } from './modules/workbench/index.ts';
import { createWorkflowsModule, type WorkflowsService } from './modules/workflows/index.ts';
import { createWorktreesModule, type WorktreesService } from './modules/worktrees/index.ts';

/** Collaborators that tests replace; production uses the defaults. */
export type AppDeps = {
  clock?: Clock;
  /** Captures log output instead of writing stdout and the log file. */
  logDestination?: DestinationStream;
  /** Encryption for stored secrets; without one, credential use fails with CREDENTIAL_UNAVAILABLE. */
  cipher?: CredentialCipher;
  /** Environment used to locate git and opencode (PATH, HOME). */
  env?: NodeJS.ProcessEnv;
  /** Normal backend entry point updates its own environment for tools which inherit it by default. */
  onStartupEnvironment?: (
    overlay: Readonly<Record<string, string>>,
    deferred: readonly string[],
    runtimeEnv: NodeJS.ProcessEnv,
  ) => void;
  /** Replaces the hosted opencode (FakeOpencode in tests and browser E2E); the runtime is then never started. */
  opencode?: OpencodeClient;
  /** GitHub / GitLab API addresses (FakeHosting in tests); the public platforms by default. */
  hosting?: HostingEndpoints;
  /** Time limit of the AI's database queries; tests shorten `DB_QUERY_TIMEOUT_MS`. */
  dbQueryTimeoutMs?: number;
  dbDrivers?: Readonly<Record<DbType, DbDriver>>;
  /** IANA time zone the assistant tells the time in and insights count days in; the system's by default. */
  timeZone?: string;
  /** Where browser tabs live (29 §5.2): Electron main, or a Chromium in development and tests; none otherwise. */
  browserHost?: BrowserHost;
};

export type App = {
  server: FastifyInstance;
  events: EventBus;
  log: Logger;
  services: {
    credentials: CredentialsService;
    ssh: SshService;
    startupEnvironment: StartupEnvironmentService;
    databaseInvestigations: DatabaseInvestigations;
    runtime: OpencodeRuntime;
    opencode: OpencodeClient;
    attempts: AttemptsService;
    attachments: AttachmentsService;
    roles: RolesService;
    workflows: WorkflowsService;
    tasks: TasksService;
    functionalTests: FunctionalTestsService;
    nodes: NodesService;
    inbox: InboxService;
    worktrees: WorktreesService;
    previews: PreviewsService;
    browser: BrowserService;
    assistant: AssistantService;
    knowledge: KnowledgeService;
    decks: DecksService;
    deckTemplates: DeckTemplatesService;
    designs: DesignsService;
    schedules: SchedulesService & { settled(): Promise<void> };
    initiatives: InitiativesService;
    search: SearchService;
    workbench: WorkbenchService & { settled(): Promise<void> };
    mcpServers: McpServersService;
  };
  /** Bearer token of the execution MCP at `/mcp/exec`. */
  mcpToken: string;
  /** Bearer token of the assistant MCP at `/mcp/assistant` (D25). */
  assistantMcpToken: string;
  /** 全量业务定义供清单核对。不会通过 MCP 暴露给模型。 */
  assistantTools(): readonly import('@modelcontextprotocol/sdk/types.js').Tool[];
  /**
   * Called once the API listens: opencode's MCP endpoint needs the port. Starts task scheduling and the hosted
   * opencode unless it is replaced or not hostable.
   */
  start(apiPort: number): Promise<void>;
  close(): Promise<void>;
};

export async function buildApp(config: AppConfig, deps: AppDeps = {}): Promise<App> {
  const clock = deps.clock ?? systemClock;
  const log = createLogger(config, clock, deps.logDestination);
  const database = openDatabase(join(config.dataDir, DATABASE_FILE), config.migrationsDir);
  const events = createEventBus();
  const unit = createUnitOfWork(database.db, events);
  const locks = createRepoLocks();

  const fastifyLog: FastifyBaseLogger = log;
  // Per-request lines would drown the state-transition log (06 §10); errors are logged by the error handler.
  // 关闭 Node 默认 300s requestTimeout，避免截断图像/文档/数据库等长耗时 MCP 工具与 SSE 流；超时由各工具与会话定时器控制。
  const server = Fastify({
    loggerInstance: fastifyLog,
    logController: new LogController({ disableRequestLogging: true }),
    requestTimeout: 0,
  });
  // Chromium 可能只建立 TCP 预连接。Node 的 HTTP 空闲连接回收不会关闭从未发出请求的连接。
  const preconnections = new Set<Socket>();
  let closingListener = false;
  server.server.on('connection', (socket) => {
    if (closingListener) {
      socket.destroy();
      return;
    }
    preconnections.add(socket);
    const forget = () => {
      preconnections.delete(socket);
      socket.off('close', forget);
      socket.off('data', forget);
    };
    socket.once('close', forget);
    socket.once('data', forget);
  });
  // 已开始的响应继续发送。它完成后才变为空闲连接，此时 Node 首次 closeIdleConnections 已经返回。
  server.addHook('onResponse', async () => {
    if (closingListener) server.server.closeIdleConnections();
  });
  server.addHook('onClose', async () => database.close());
  registerTokenAuth(server, config.apiToken);
  registerErrorHandling(server, { serveSpa: config.webDir !== undefined });
  registerSseHub(server, events);

  const settings = createSettingsModule({
    db: database.db,
    events,
    clock,
    validate: validateNetworkSettings,
    validateEffort,
  });
  const credentials = createCredentialsModule({ db: database.db, clock, cipher: deps.cipher ?? unavailableCipher });
  const startupEnvironment = createStartupEnvironmentModule({ db: database.db, credentials: credentials.service });
  const env = scopedStartupEnvironment(deps.env ?? process.env);
  const installOverlay = ({ env: overlay, deferred }: { env: Record<string, string>; deferred: string[] }) => {
    applyStartupEnvironment(env, overlay, deferred);
    deps.onStartupEnvironment?.(overlay, deferred, env);
  };
  const startup = await startupEnvironment.service.resolve();
  installOverlay(startup);
  if (startup.deferred.length > 0) {
    log.info({ count: startup.deferred.length }, 'startup credentials were deferred until unlock');
    credentials.service.onUnlock(async () => {
      try {
        const restored = await startup.retryDeferred();
        installOverlay(restored);
        if (Object.keys(restored.env).some((key) => /^(?:HTTPS?|ALL|NO)_PROXY$/i.test(key)))
          network.refreshProxyEnvironment();
      } catch {
        log.warn('deferred startup credentials could not be resolved after unlock');
      }
    });
  }
  const network = await createNetworkModule({ settings: settings.service, events, env, dataDir: config.dataDir, log });
  server.addHook('onClose', async () => network.close());
  const mcpServers = createMcpServersModule({
    db: database.db,
    unit,
    clock,
    credentials: credentials.service,
    env,
    log,
  });
  const search = createSearchModule({ db: database.db });
  const prompts = loadPrompts(config.promptsDir);
  // Per-launch secrets of the two MCP endpoints, separate from the renderer token and from each other (D25).
  const mcpToken = randomBytes(32).toString('hex');
  const assistantMcpToken = randomBytes(32).toString('hex');
  let apiPort: number | undefined;
  let waitingForHeaderUnlock = false;
  const preferences = createOpencodePreferences(database.db, clock, credentials.service);
  const prepareOpencode = async (version: string) => {
    if (apiPort === undefined) throw new Error('opencode started before the API listens');
    const api = `http://127.0.0.1:${apiPort}`;
    const offline = settings.service.get('network.offline');
    let headers: Record<string, string>;
    try {
      headers = await startupEnvironment.headers.values();
      waitingForHeaderUnlock = false;
    } catch (error) {
      waitingForHeaderUnlock = error instanceof AppError && error.code === ErrorCode.CredentialLocked;
      throw error;
    }
    const hasHeaders = Object.keys(headers).length > 0;
    const managedMcp = await mcpServers.service.opencodeEntries();
    const mcpTimeoutMs = Math.max(
      MCP_TOOL_TIMEOUT_MS,
      settings.service.get('attempt.timeoutMinutes') * 60_000,
      settings.service.get('ai.imageAnalysisTimeoutSeconds') * 1000 + 30_000,
    );
    const input = {
      runtimeVersion: version,
      mcpUrl: `${api}${MCP_EXEC_PATH}`,
      mcpToken,
      assistantMcpUrl: `${api}${MCP_ASSISTANT_PATH}`,
      assistantMcpToken,
      mcpTimeoutMs,
      managedMcp,
      pluginFile: config.opencodePluginFile,
      skillsDir: config.skillsDir,
      prompts,
      shell: undefined,
      offline,
    };
    return { input, headers, hasHeaders };
  };
  const home = host.homeDir(deps.env ?? process.env);
  const local =
    deps.opencode === undefined &&
    (config.nodeEnv !== 'test' || config.desktop) &&
    env.AW_OPENCODE_MANAGED_ONLY !== '1' &&
    home
      ? {
          preferences,
          env,
          directory: join(config.dataDir, 'opencode-bridge'),
          prepare: prepareOpencode,
          plugin: createLocalPlugin({
            config,
            home,
            prompts,
            log,
            contextEnabled: () => settings.service.get('ai.contextEngine'),
            managedNames: () =>
              mcpServers.service
                .list()
                .filter((server) => server.enabled)
                .map((server) => server.name),
          }),
        }
      : undefined;
  const runtime = createOpencodeRuntime({
    env,
    ...(local && { local }),
    binaryPath: () => settings.service.get('opencode.binaryPath'),
    launchEnv: async (version) => {
      const { input, headers, hasHeaders } = await prepareOpencode(version);
      const launchEnv = opencodeLaunchEnv({
        ...input,
        shell: await locateOpencodeShell(env),
        readHeaderInput: hasHeaders,
      });
      // opencode's grep, glob and skill tools run rg, downloading it when missing: not on intranet machines (D213).
      const ripgrep = config.ripgrepDir === undefined ? {} : host.pathAppending(env, config.ripgrepDir);
      return {
        env: { ...launchEnv, ...ripgrep },
        offline: input.offline,
        ...(hasHeaders ? { headerInput: JSON.stringify(headers) } : {}),
      };
    },
    networkEnv: network.opencodeEnv,
    log,
    events,
    clock,
    logDir: join(config.dataDir, 'logs'),
  });
  const opencode = deps.opencode ?? createRuntimeClient(runtime, log);
  async function supportsEffort(effort: ModelEffort, selectedModel: () => string | null) {
    const { available, defaultModel } = await opencode.listModels();
    const selected = selectedModel() ?? defaultModel;
    const model = available.find((m) => `${m.providerId}/${m.modelId}` === selected);
    return (
      selected === effort.model && !!model && (effort.variant === null || !!model.variants?.includes(effort.variant))
    );
  }
  async function validateEffort(effort: ModelEffort, selectedModel: () => string | null) {
    if (!(await supportsEffort(effort, selectedModel))) {
      throw new AppError(ErrorCode.ValidationFailed, 'The selected model does not offer this variant');
    }
  }
  // Before the API and database close: opencode's last requests and events still reach a working backend.
  server.addHook('preClose', async () => {
    // 先停止发放名额。随后释放活动轮次时，不能把排队的来信交给正在关闭的运行时。
    ssh.service.dispose();
    modelSlots.service.dispose();
    await nodes.service.stopRepositoryRuns();
    // 临时碎碎念会话须在运行时关闭前取消并删除。
    await assistant.stopWhisper();
    await assistant.service.dispose();
    await opencode.shutdown();
  });
  // The hosted runtime can start only once the API listens (its MCP endpoint needs the port) and when no fake
  // replaces it; start() decides that, after which a recheck may start a newly hostable runtime too.
  let hosting = false;
  const startHostedRuntime = async () => {
    if (hosting) await runtime.startIfDown();
  };
  credentials.service.onUnlock(async () => {
    if (!hosting) return;
    const current = await runtime.snapshot();
    if (
      waitingForHeaderUnlock ||
      (current.status === RuntimeStatus.Crashed && current.issue === OpencodeIssue.Credentials)
    )
      await startHostedRuntime();
  });
  const ssh = createSshModule({
    files: (): import('./modules/ssh/index.ts').SshFileAccess => assistant.service.sshFiles,
    env,
    db: database.db,
    credentials: credentials.service,
    unit,
    clock,
  });
  const databases = createDatabasesModule({
    env,
    db: database.db,
    clock,
    log,
    credentials: credentials.service,
    drivers: deps.dbDrivers ?? createDbDrivers(settings.service.getAll, env),
    queryTimeoutMs: deps.dbQueryTimeoutMs ?? DB_QUERY_TIMEOUT_MS,
  });
  const hostingEndpoints = deps.hosting ?? PUBLIC_HOSTING;
  const hostingAccounts = createHostingModule({
    db: database.db,
    clock,
    credentials: credentials.service,
    endpoints: hostingEndpoints,
  });
  const trialCheckout = trialCheckoutMatcher(config.dataDir);
  const projects = createProjectsModule({
    db: database.db,
    clock,
    locks,
    credentials: credentials.service,
    databases: databases.service,
    hosting: hostingEndpoints,
    hostingAccounts: hostingAccounts.service,
    managedCheckout: (directory): boolean =>
      trialCheckout(directory) ||
      worktrees.service.owns(directory) ||
      assistant.service.development.hasIsolatedDirectory(directory),
  });
  const system = createSystemModule({
    config,
    env,
    runtime,
    opencode,
    credentials: credentials.service,
    // 初始化项目的模型目录也会执行本地插件。环境检查与对话使用同一份项目授权。
    projects: { list: () => assistant.service.development.modelProjects() },
    preferences,
    configure: async (reconnect) => {
      if (hosting) await runtime.configure(reconnect);
    },
    startRuntime: startHostedRuntime,
  });
  // Built-in roles and workflows of this app version are written on every start (13).
  const roles = createRolesModule({
    db: database.db,
    clock,
    log,
    validateEffort,
    supportsEffort,
    defaultModel: () => settings.service.get('ai.defaultModel'),
    supportsImage: async (model) =>
      (await opencode.listModels()).available.some((m) => m.supportsImage && model === `${m.providerId}/${m.modelId}`),
  });
  roles.service.syncBuiltin(loadBuiltinRoles(config.promptsDir));
  const workflows = createWorkflowsModule({ db: database.db, unit, clock, log, roles: roles.service });
  workflows.service.syncBuiltin(loadBuiltinWorkflows(config.promptsDir));
  const designsRepo = createDesignsRepo(database.db);
  syncBuiltinDesignTemplates(designsRepo, unit, clock, loadBuiltinDesignTemplates(config.promptsDir));
  const modelSlots = createModelSlotsModule({ settings: settings.service, events, log });
  const sessions = createSessionDispatcher({ opencode, slots: modelSlots.service, clock, log });
  const snapshots = createBudgetSnapshots();
  const compactions = createContextCompactions({
    db: database.db,
    clock,
    opencode,
    sessions,
    roles: roles.service,
    settings: settings.service,
    notify(owner, event, detail) {
      if (owner.kind === 'assistant') assistant.service.contextNotice(owner.id, event, detail);
      else attempts.service.contextNotice(owner.id, event, detail);
    },
    published(owner, sessionId) {
      snapshots.delete(sessionId);
      if (owner.kind === 'assistant') {
        log.info({ conversationId: owner.id, sessionId }, 'assistant context compacted');
        assistant.service.publish(owner.id);
      }
    },
  });
  const skills = createSkillsModule({
    prompts,
    budget: snapshots.get,
    toolBytes: (execution, sessionId, directory, model) => {
      const owner = execution
        ? attempts.service.contextOwner(sessionId, directory)
        : assistant.service.contextOwner(sessionId, directory);
      return owner ? mcpToolBytes({ owner, directory, model, sessionId }) : undefined;
    },
    sessions,
    opencode,
    settings: settings.service,
    env,
    dataDir: config.dataDir,
    db: database.db,
    unit,
    projects: projects.service,
    workflows: workflows.service,
    roles: roles.service,
    skillsDir: config.skillsDir,
  });
  const inbox = createInboxModule({ db: database.db, unit, clock, log });
  server.addHook('preClose', () => sessions.close());
  const databaseInvestigations = createDatabaseInvestigations({
    db: database.db,
    clock,
    databases: databases.service,
    sessions,
    opencode,
    model: () => {
      const role = roles.service.getByKey(BuiltinRoleKey.DatabaseAnalyst);
      return {
        model: role.model ?? settings.service.get('ai.defaultModel'),
        efforts: modelEfforts(settings.service.getAll(), role),
      };
    },
    dataDir: config.dataDir,
    log,
  });
  databaseInvestigations.recover();
  const unsubscribeDatabaseInvestigations = events.subscribe((event) => {
    if (
      event.type === ServerEventType.TaskDeleted ||
      (event.type === ServerEventType.RuntimeUpdated && event.data.status === RuntimeStatus.Ready)
    ) {
      void databaseInvestigations
        .cleanup()
        .catch((error) => log.warn({ err: error }, 'database investigation cleanup failed'));
    }
  });
  server.addHook('preClose', async () => {
    unsubscribeDatabaseInvestigations();
    await databaseInvestigations.dispose();
  });

  const permissionReviewer = createPermissionReviewer({
    db: database.db,
    sessions,
    settings: settings.service,
    roles: roles.service,
    clock,
    log,
    opencode,
  });
  const imageAnalysis = createImageAnalysis({
    roles: roles.service,
    clock,
    settings: settings.service,
    sessions,
    opencode,
  });
  const attempts = createAttemptsModule({
    assertTaskDirectory: (taskId, directory): void => worktrees.service.assertTaskDirectory(taskId, directory),
    hiddenTools: (attempt, agent): ReadonlySet<McpToolName> => mcp.registry.hidden(attempt, agent),
    compactions,
    permissionReviewer,
    effortsForRole: (id) => modelEfforts(settings.service.getAll(), id ? roles.service.get(id) : undefined),
    taskPolicy: (id) => readTaskPermissionPolicy(database.db, id),
    readonlyPolicy: (kind, id): ReadonlyPermissionPolicy | undefined => {
      if (isDesignAttemptKind(kind)) return designs.permissionPolicy(id);
      if (kind === AttemptKind.Research) return readKnowledgePermissionPolicy(database.db, id);
      if (kind === AttemptKind.GitReview) return gitReviews.service.permissionPolicy(id);
      return undefined;
    },
    sessions,
    skills: skills.service,
    taskSkills: (id) => readTaskSkills(database.db, id),
    db: database.db,
    unit,
    events,
    clock,
    log,
    opencode,
    inbox: inbox.service,
    settings: settings.service,
    projects: projects.service,
    prompts,
    dataDir: config.dataDir,
    slots: modelSlots.service,
  });
  const worktrees = createWorktreesModule({
    db: database.db,
    projects: projects.service,
    taskCheckouts: (ids) => readTaskCheckouts(database.db, ids),
    clock,
    log,
    locks,
    settings: settings.service,
    dataDir: config.dataDir,
  });
  const previews = createPreviewsModule({
    acquireWrite: (directory): (() => void) => assistant.service.development.acquireWrite(directory),
    isFrontend: (taskId): boolean => tasks.service.isFrontend(taskId),
    clock,
    log,
    events,
    env,
    settings: settings.service,
    projects: projects.service,
    worktrees: worktrees.service,
    dataDir: config.dataDir,
  });
  const office = createOffice({ clock, workerFile: config.officeWorkerFile });
  const excel = createExcelScripts(office, clock);
  const attachments = createAttachmentsModule({
    env,
    db: database.db,
    unit,
    clock,
    log,
    projects: projects.service,
    worktrees: worktrees.service,
    prompts,
    office,
    dataDir: config.dataDir,
  });
  server.addHook('preClose', async () => {
    attachments.service.stopCleanup();
    await attachments.service.settled();
  });
  const documentProcessor = createDocumentProcessor({
    attachments: attachments.service,
    roles: roles.service,
    sessions,
    settings: settings.service,
    opencode,
  });
  // Dev servers end with the backend: nothing else stops them once it is gone.
  server.addHook('preClose', () => previews.service.stopAll());
  const browser = createBrowserModule({
    assistantContext: (id): Pick<import('@aw/shared').AssistantConversationDTO, 'workspace' | 'agent'> =>
      assistant.service.get(id),
    db: database.db,
    activity: createBrowserActivity(database.db, clock, events),
    host: deps.browserHost ?? unavailableBrowserHost,
    clock,
    log,
    events,
    settings: settings.service,
    network: network.browserNetwork,
    projects: projects.service,
    previews: previews.service,
    dataDir: config.dataDir,
    attemptFilesDir: (attemptId) => attempts.filesDirOf(attempts.service.get(attemptId)),
  });
  // Before the previews stop: a tab holds a preview's lease.
  server.addHook('preClose', () => browser.service.closeAll());
  const plans = createPlansModule({ db: database.db, unit, clock, log });
  const deliveries = createDeliveryModule({ db: database.db, unit, clock, log });
  const acceptance = createAcceptanceModule({
    attempts: attempts.service,
    browser: browser.service,
    roles: roles.service,
    settings: settings.service,
    prompts,
    log,
    clock,
    env,
  });
  const projectRuntime = createProjectRuntimeService({
    db: database.db,
    log,
    clock,
    env,
    locks,
    projects: projects.service,
    acceptance: acceptance.service,
    dataDir: config.dataDir,
  });
  server.addHook('onReady', () => projectRuntime.recover());
  server.addHook('preClose', () => projectRuntime.stopAll());
  const projectModules = createProjectModules({
    db: database.db,
    projects: projects.service,
    log,
    clock,
    env,
    locks,
    dataDir: config.dataDir,
  });
  server.addHook('onReady', () => projectModules.recover());
  server.addHook('preClose', () => projectModules.stopAll());
  const readyDesignKnowledge = createReadyDesignKnowledgeReader(designsRepo, attempts.service);
  const projectDesignContext = (projectId: string, targetSha: string | null) =>
    renderProjectDesignCatalog(readyDesignKnowledge.readyDesigns(projectId), targetSha);
  const nodes = createNodesModule({
    runReplay: (attempt, ctx, replay, signal) =>
      runComparisonReplay(
        replay.command,
        replayScenarios(replay, nodes.service.listByTask(ctx.taskId)),
        ctx,
        attempts.filesDirOf(attempt),
        env,
        signal,
      ),
    isComparisonReplayTask: (id): boolean => tasks.service.isComparisonReplayTask(id),
    runOptimization: (attempt, ctx, key, signal) =>
      runPerformanceOptimization(ctx, key, {
        dataDir: config.dataDir,
        env,
        signal,
        check: acceptance.service.runCommand,
        cases: (commit, behavior) => functionalTests.service.runOptimizationCases(attempt, commit, behavior, signal),
      }),
    projectDesignContext,
    runIdeaCheck: (ctx, changedPaths, signal) =>
      runIdeaAcceptance({
        worktreePath: ctx.directory,
        beforeSpawn: ctx.assertCheckout,
        repoPath: ctx.repoPath,
        changedPaths,
        clock,
        env,
        signal,
      }),
    runBrowserCase: (attempt, test, signal) => {
      const owner = {
        id: attempt.id,
        taskId: attempt.taskId,
        projectId: attempts.service.projectOf(attempt.id),
        filesDir: attempts.filesDirOf(attempt),
        browserTest: test.scope,
        savedCase: true,
      };
      return runBrowserCase(browser.service, owner, test, signal, (step, reason) =>
        attempts.service.waitForLocalInput(attempt.id, () =>
          browser.service.caseHandoffs.wait(owner, step, reason, signal),
        ),
      );
    },
    isPerformanceTask: (id): boolean => tasks.service.isPerformanceTask(id),
    isBrowserTestTask: (id): boolean => tasks.service.browserTest(id) !== null,
    db: database.db,
    unit,
    clock,
    log,
    attempts: attempts.service,
    acceptance: acceptance.service,
    inbox: inbox.service,
    roles: roles.service,
    settings: settings.service,
    prompts,
    locks,
  });
  const resolveCheckout: ResolveCheckout = (id, workspaceId) =>
    assistant.service.development.resolveCheckout(id, workspaceId);
  const checkoutDeps = {
    resolveCheckout,
    workspaceDirectory: (id: string, workspaceId: string) =>
      assistant.service.development.workspaceDirectory(id, workspaceId),
  };
  const knowledge = createKnowledgeModule({
    ...checkoutDeps,
    readDesignSection: (projectId, input) => designs.service.readProjectSection(projectId, input),
    countProjectDesigns: designsRepo.countProjectDesigns,
    projectDesignContext: (projectId) => projectDesignContext(projectId, null),
    db: database.db,
    unit,
    clock,
    attempts: attempts.service,
    attachments: attachments.service,
    projects: projects.service,
    databases: databases.service,
    inbox: inbox.service,
    roles: roles.service,
    settings: settings.service,
    prompts,
    browser: browser.service,
  });
  const gitReviews = createGitReviewsModule({
    ...checkoutDeps,
    designs: designsRepo,
    readKnowledge: createReviewKnowledgeReader(designsRepo),
    db: database.db,
    unit,
    clock,
    log,
    attempts: attempts.service,
    projects: projects.service,
    roles: roles.service,
    settings: settings.service,
    prompts,
  });
  const requirements = createRequirementsModule({ db: database.db, clock });
  const tasks = createTasksModule({
    acquireWrite: (directory): (() => void) => assistant.service.development.acquireWrite(directory),
    resolveReplayCases: (projectId, cases) => functionalTests.service.resolveReplayCases(projectId, cases),
    resolvePerformanceCases: (projectId, cases) => functionalTests.service.resolveOptimizationCases(projectId, cases),
    env,
    selectProjectModule: projectModules.select,
    selectProjectCompound: projectModules.selectCompound,
    skills: skills.service,
    office,
    opencode,
    previews: previews.service,
    gitNetwork: network.gitEnv,
    db: database.db,
    unit,
    events,
    clock,
    log,
    settings: settings.service,
    prompts,
    projects: projects.service,
    workflows: workflows.service,
    roles: roles.service,
    worktrees: worktrees.service,
    plans: plans.service,
    nodes: nodes.service,
    attempts: attempts.service,
    browser: browser.service,
    attachments: attachments.service,
    requirements: requirements.service,
    inbox: inbox.service,
    deliveries: deliveries.service,
    databases: databases.service,
    knowledge: knowledge.service,
    gitReviews: gitReviews.service,
    readyDesignKnowledge,
    locks,
    dataDir: config.dataDir,
  });
  server.addHook('preClose', () => tasks.service.stopPerformancePreparations());
  const functionalTests = createFunctionalTestsModule({
    assertTaskDirectory: worktrees.service.assertTaskDirectory,
    env,
    projectDirectory: (id) => projects.service.getRepository(id).repoPath,
    db: database.db,
    rerunOrigin: (taskId) => findTestRerunOrigin(database.db, taskId),
    unit,
    clock,
    events,
    task: tasks.service.detail,
    attempts: attempts.service,
    browser: browser.service,
    previews: previews.service,
    filesDirOf: attempts.filesDirOf,
    log,
  });
  const testFollowups = createTestFollowups({
    db: database.db,
    unit,
    tasks: tasks.service,
    projects: projects.service,
    workflows: workflows.service,
    tests: functionalTests.service,
    events,
    log,
  });
  server.addHook('preClose', () => testFollowups.close());
  server.addHook('preClose', () => functionalTests.service.stopAll());
  worktrees.service.onBeforeRemove(async (worktree) => {
    await nodes.service.stopRepositoryRuns(worktree.taskId);
    await functionalTests.service.stop(worktree.taskId);
  });
  tasks.service.onProjectDeleted((id) => {
    projectRuntime.abortProject(id);
    projectModules.abortProject(id);
    queueMicrotask(() => {
      void databaseInvestigations
        .cleanup()
        .catch((error) => log.warn({ err: error }, 'database investigation cleanup failed'));
    });
  });
  const batches = createBatchesModule({
    db: database.db,
    unit,
    clock,
    log,
    settings: settings.service,
    workflows: workflows.service,
    tasks: tasks.service,
  });
  const initiatives = createInitiativesModule({
    projectDesignContext: (projectId, targetSha) =>
      renderBreakdownDesignSummary(readyDesignKnowledge.read(projectId, targetSha), targetSha),
    hasReadyDesign: readyDesignKnowledge.hasReadyDesign,
    db: database.db,
    unit,
    events,
    clock,
    log,
    settings: settings.service,
    workflows: workflows.service,
    tasks: tasks.service,
    attachments: attachments.service,
    attempts: attempts.service,
    projects: projects.service,
    roles: roles.service,
    prompts,
  });
  // Built-in composition templates of this app version, like the built-in workflows (34 §15.3).
  initiatives.service.templates.syncBuiltin(BUILTIN_INITIATIVE_TEMPLATES);
  const scheduler = createScheduler({
    tasks: tasks.service,
    nodes: nodes.service,
    attempts: attempts.service,
    settings: settings.service,
    roles: roles.service,
    slots: modelSlots.service,
    events,
    log,
  });
  const timeZone = deps.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const schedules = createSchedulesModule({
    db: database.db,
    unit,
    events,
    clock,
    log,
    timeZone,
    workflows: workflows.service,
    tasks: tasks.service,
    inbox: inbox.service,
  });
  // Stopped before the database closes: a check must not run against a closed database.
  server.addHook('preClose', async () => {
    schedules.timer.stop();
    await schedules.timer.settled();
  });
  const insights = createInsightsModule({
    db: database.db,
    clock,
    timeZone,
    tasks: tasks.service,
    assistantCache: snapshots.assistantCache,
  });
  const storage = createStorageModule({
    dataDir: config.dataDir,
    clock,
    settings: settings.service,
    tasks: tasks.service,
  });
  const team = createTeamModule({
    db: database.db,
    unit,
    events,
    clock,
    log,
    timeZone,
    projects: projects.service,
    attempts: attempts.service,
    roles: roles.service,
    settings: settings.service,
    prompts,
  });
  const repository = createRepositoryModule({
    resolveCheckout,
    choices: (id, listed) => assistant.service.development.choices(id, listed),
    acquireWrite: (directory, ownerId) => assistant.service.development.acquireWrite(directory, ownerId),
    projects: projects.service,
    tasks: tasks.service,
    worktrees: worktrees.service,
    locks,
    log,
    gitNetwork: network.gitEnv,
  });
  const debug = createDebugModule({ attempts: attempts.service, settings: settings.service, prompts });
  const designs = createDesignsModule({
    ...checkoutDeps,
    repo: designsRepo,
    databases: databases.service,
    attempts: attempts.service,
    projects: projects.service,
    inbox: inbox.service,
    settings: settings.service,
    assetsDir: config.designSiteAssetsDir,
    copyFile: config.designSiteCopyFile,
    unit,
    clock,
    log,
    prompts,
  });
  server.addHook('preClose', async () => designs.service.close());
  const decks = createDecksModule({
    ...checkoutDeps,
    db: database.db,
    unit,
    clock,
    attempts: attempts.service,
    projects: projects.service,
    tasks: tasks.service,
    knowledge: knowledge.service,
    design: designs.service.get,
    gitReview: gitReviews.service.get,
    browser: browser.service,
    inbox: inbox.service,
    settings: settings.service,
    prompts,
    dataDir: config.dataDir,
  });
  const mcp = createMcpModule({
    excel,
    databaseInvestigations,
    events,
    token: mcpToken,
    functionalTests: functionalTests.service,
    attempts: attempts.service,
    tasks: tasks.service,
    acceptance: acceptance.service,
    debug: debug.service,
    knowledge: knowledge.service,
    decks: decks.service,
    designSubmissions: designs.submissions,
    designs: designs.service,
    gitReviews: gitReviews.service,
    commitDrafts: gitReviews.drafts,
    team: team.service,
    initiatives: initiatives.service,
    attachments: attachments.service,
    office,
    browser: browser.service,
    filesDirOf: attempts.filesDirOf,
    imageAnalysis,
    documentProcessor,
    log,
  });
  mcp.register(server);
  const contextEnabled = () => settings.service.get('ai.contextEngine');
  const directoryManaged = (directory: string): boolean =>
    !!worktrees.service.taskAt(directory) ||
    projects.service.hasDirectory(directory) ||
    directory === decks.service.blankDir ||
    assistant.service.isFilesDirectory(directory) ||
    assistant.service.isWorkspaceDirectory(directory) ||
    attempts.service.hasActiveDirectory(directory);
  let executionTools: McpToolInfo[] | undefined;
  const mcpToolBytes: ReturnType<typeof createContextToolMeter> = createContextToolMeter(
    opencode,
    (owner, directory) => {
      if (owner.kind === 'attempt') {
        const attempt = attempts.service.get(owner.id);
        executionTools ??= mcp.registry.info();
        const hidden = mcp.registry.hidden(attempt);
        return {
          agent: attempts.service.liveAgentOf(owner.id),
          transmitted: executionTools,
          tools: executionTools.filter((tool) => !hidden.has(tool.name)),
        };
      }
      const role = assistant.service.developmentRole(owner.id);
      return {
        agent: role ? DEVELOPMENT_AGENT_NAME[role] : OPENCODE_ASSISTANT_AGENT,
        tools: assistant.registry.visible(owner.id),
        ...assistant.externalTools(directory, owner.id, role),
      };
    },
  );
  const inspectContext = createContextInspector(
    opencode,
    snapshots,
    compactions,
    prompts,
    mcpToolBytes,
    (directory) => contextEnabled() && directoryManaged(directory),
  );
  const stopWatchingContext = opencode.subscribe((event) => {
    if (event.type === OpencodeEventType.RuntimeLost) mcpToolBytes.clear();
    if (event.type === OpencodeEventType.Message && event.bill) snapshots.complete(event, clock.now());
    if (event.type === OpencodeEventType.Deleted) {
      snapshots.forget(event.sessionId);
      compactions.clear(event.sessionId);
    }
    if (event.type === OpencodeEventType.Compacted) {
      snapshots.delete(event.sessionId);
      compactions.onCompacted(event.sessionId);
    }
  });
  server.addHook('preClose', async () => {
    stopWatchingContext();
  });
  registerContextRoutes(server, {
    edit: (owner, event) => assistant.service.developmentHistory.edit(owner.id, event),
    manage: (owner, sessionId, model, reason) =>
      owner.kind === 'attempt'
        ? attempts.service.manageContext(sessionId, model, reason)
        : assistant.service.manageContext(owner.id, model, reason),
    snapshots,
    compactions,
    signal: (owner, sessionId) =>
      owner.kind === 'attempt'
        ? attempts.service.delegationSignal(owner.id, sessionId)
        : assistant.service.delegationSignal(owner.id, sessionId),
    token: mcpToken,
    enabled: contextEnabled,
    directoryManaged,
    owner: (sessionId, directory) =>
      attempts.service.contextOwner(sessionId, directory) ?? assistant.service.contextOwner(sessionId, directory),
    block: (owner, sessionId) => attempts.service.blockContext(sessionId, owner.id),
    toolBytes: mcpToolBytes,
    log,
  });
  attempts.registerRoutes(server);
  tasks.registerRoutes(server);
  browser.registerRoutes(server);
  attachments.registerRoutes(server);
  ssh.registerRoutes(server);
  decks.registerRoutes(server);
  const workbench = createWorkbenchModule({
    db: database.db,
    unit,
    clock,
    log,
    timeZone,
    projects: projects.service,
    settings: settings.service,
    events,
    aiRunner: createWorkbenchAiRunner({
      opencode,
      sessions,
      clock,
      settings: settings.service,
      timeZone,
      readDiscussion: (id, projectId, start, end) => assistant.service.dailyDiscussion(id, projectId, start, end),
    }),
  });
  server.addHook('preClose', async () => {
    workbench.scheduler.stop();
    await workbench.scheduler.settled();
  });
  const operations: OperationImpl[] = [
    implement(getAssistantContextOp, ({ id }) => inspectContext(assistant.service.contextSource(id))),
    implement(getAttemptContextOp, ({ id }) => inspectContext(attempts.service.contextSource(id))),
    ...settings.operations,
    ...startupEnvironment.operations,
    ...system.operations,
    ...modelSlots.operations,
    ...credentials.operations,
    ...mcpServers.operations,
    ...search.operations,
    ...workbench.operations,
    ...storage.operations,
    ...projects.operations,
    ...projectModules.operations,
    ...projectRuntimeOperations(projectRuntime),
    ...hostingAccounts.operations,
    ...attachments.operations,
    ...previews.operations,
    ...browser.operations,
    ...databases.operations,
    ...ssh.operations,
    ...roles.operations,
    ...workflows.operations,
    ...skills.operations,
    ...tasks.operations,
    ...functionalTests.operations,
    ...testFollowups.operations,
    ...batches.operations,
    ...initiatives.operations,
    ...schedules.operations,
    ...knowledge.operations,
    ...decks.operations,
    ...designs.operations,
    ...insights.operations,
    ...team.operations,
    ...plans.operations,
    ...inbox.operations,
    ...attempts.operations,
    ...repository.operations,
    ...gitReviews.operations,
    ...mcp.operations,
    // The debug entry exists in development builds only (M2-09).
    ...(config.nodeEnv === 'production' ? [] : debug.operations),
  ];
  const assistant = createAssistantModule({
    ssh: ssh.service,
    workbench: workbench.service,
    insights: insights.service,
    databases: databases.service,
    pruneTargets: repository.service.pruneTargets,
    workspaceOccupied: (id, directory) =>
      gitReviews.service.occupiesWorkspace(id, directory) ||
      attempts.service.hasActiveDirectory(directory) ||
      worktrees.service.owns(directory),
    excel,
    compactions,
    roles: roles.service,
    locks,
    functionalTests: functionalTests.service,
    inbox: inbox.service,
    designs: designs.service,
    permissionReviewer,
    databaseInvestigations,
    sessions,
    skills: skills.service,
    browser: browser.service,
    db: database.db,
    unit,
    events,
    clock,
    log,
    opencode,
    settings: settings.service,
    prompts,
    tasks: tasks.service,
    projects: projects.service,
    workflows: workflows.service,
    knowledge: knowledge.service,
    decks: decks.service,
    batches: batches.service,
    schedules: schedules.service,
    initiatives: initiatives.service,
    gitReviews: gitReviews.service,
    team: team.service,
    attachments: attachments.service,
    office,
    slots: modelSlots.service,
    dataDir: config.dataDir,
    timeZone,
    imageAnalysis,
    documentProcessor,
    token: assistantMcpToken,
    operations,
    appStatus: async () => ({
      runtime: (await runtime.snapshot()).status,
      projects: projects.service.list().length,
      activeTasks: tasks.service.countActive(),
      blockingInbox: inbox.service.countBlocking(),
    }),
  });
  assistant.register(server);
  mountOperations(server, [...operations, ...assistant.operations]);

  // Recovery from the previous run (03 §2.1): attempts first (their nodes and tasks react to the interruption), then
  // what is left of nodes and tasks. Scheduling starts once the API listens (start()).
  functionalTests.service.recover();
  testFollowups.recover();
  attempts.service.recover();
  team.service.analyses.recover();
  nodes.service.recover();
  await worktrees.service.recover({
    projects: projects.service,
    hasWorkspace: assistant.service.development.hasDirectory,
  });
  tasks.service.recover();
  initiatives.service.recover();

  if (config.webDir !== undefined) await server.register(fastifyStatic, { root: config.webDir });
  server.addHook('preClose', async () => {
    closingListener = true;
    for (const socket of preconnections) socket.destroy();
  });
  return {
    server,
    events,
    log,
    services: {
      ssh: ssh.service,
      credentials: credentials.service,
      startupEnvironment: startupEnvironment.service,
      databaseInvestigations,
      runtime,
      opencode,
      attempts: attempts.service,
      attachments: attachments.service,
      roles: roles.service,
      workflows: workflows.service,
      tasks: tasks.service,
      functionalTests: functionalTests.service,
      nodes: nodes.service,
      inbox: inbox.service,
      worktrees: worktrees.service,
      previews: previews.service,
      browser: browser.service,
      assistant: assistant.service,
      knowledge: knowledge.service,
      decks: decks.service,
      deckTemplates: decks.templates,
      designs: designs.service,
      schedules: { ...schedules.service, settled: schedules.timer.settled },
      initiatives: initiatives.service,
      search: search.service,
      workbench: { ...workbench.service, settled: workbench.scheduler.settled },
      mcpServers: mcpServers.service,
    },
    mcpToken,
    assistantMcpToken,
    assistantTools: assistant.registry.catalog,
    async start(port) {
      apiPort = port;
      hosting = deps.opencode === undefined;
      // Sessions can only call back once the API listens; the scheduler waits for the runtime by itself.
      scheduler.start();
      // Schedules missed while the app was closed are due now and run once (22 §4).
      schedules.timer.start();
      workbench.scheduler.start();
      await attachments.service.startCleanup();
      await startHostedRuntime();
      await databaseInvestigations.cleanup();
      await assistant.start();
    },
    close: () => server.close(),
  };
}
