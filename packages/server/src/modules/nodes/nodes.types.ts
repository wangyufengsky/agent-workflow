import type { Prompts } from '@aw/builtin';
import type {
  Acceptance,
  AttemptDTO,
  BrowserCase,
  BrowserCaseReport,
  ComparisonReplay,
  PerformanceOptimization,
  PerformanceRun,
  PlanGraph,
  ReplayEvidence,
} from '@aw/shared';
import type { Clock } from '../../core/clock.ts';
import type { Db } from '../../core/db/database.ts';
import type { UnitOfWork } from '../../core/db/unit-of-work.ts';
import type { Logger } from '../../core/logger.ts';
import type { AcceptanceService } from '../acceptance/index.ts';
import type { AttemptsService, PromptImageSource } from '../attempts/index.ts';
import type { RepoLocks } from '../git/index.ts';
import type { InboxService } from '../inbox/index.ts';
import type { RolesService } from '../roles/index.ts';
import type { SettingsService } from '../settings/index.ts';

export type NodesServiceDeps = {
  db: Db;
  unit: UnitOfWork;
  clock: Clock;
  log: Logger;
  attempts: AttemptsService;
  acceptance: AcceptanceService;
  inbox: InboxService;
  roles: RolesService;
  settings: SettingsService;
  prompts: Prompts;
  locks: RepoLocks;
  projectDesignContext: (projectId: string, targetSha: string | null) => string;
  runIdeaCheck: (
    ctx: NodeRunContext,
    changedPaths: string[],
    signal: AbortSignal,
  ) => ReturnType<typeof import('../project-modules/index.ts').runIdeaAcceptance>;
  runBrowserCase: (attempt: AttemptDTO, test: BrowserCase, signal: AbortSignal) => Promise<BrowserCaseReport>;
  runOptimization: (
    attempt: AttemptDTO,
    ctx: NodeRunContext,
    key: string,
    signal: AbortSignal,
  ) => Promise<PerformanceRun>;
  runReplay: (
    attempt: AttemptDTO,
    ctx: NodeRunContext,
    replay: ComparisonReplay,
    signal: AbortSignal,
  ) => Promise<ReplayEvidence>;
  isComparisonReplayTask: (taskId: string) => boolean;
  isPerformanceTask: (taskId: string) => boolean;
  isBrowserTestTask?: (taskId: string) => boolean;
};

/** What running a node needs to know about its task; the tasks module provides it. */
export type NodeRunContext = {
  taskId: string;
  projectId: string;
  taskKey: string;
  taskTitle: string;
  workflowKey: string;
  performanceOptimization?: PerformanceOptimization & { targetBranch: string };
  browserTest?: boolean;
  functionalTest?: boolean;
  browserCase?: BrowserCase;
  requirement: (directImages?: boolean) => string;
  images: readonly PromptImageSource[];
  /** The task worktree. */
  directory: string;
  assertCheckout(): void;
  comparisonSnapshot?: string;
  comparisonReplay?: ComparisonReplay;
  /** The project repository, whose lock guards ref changes (D37). */
  repoPath: string;
  baseCommit: string;
  /** The project check command, which a reviewer may run without asking (12 §2). */
  checkCommand: string | null;
  askOnUncertainty: boolean;
};

export type MaterializeInput = {
  taskId: string;
  planId: string;
  graph: PlanGraph;
  useIdea?: boolean;
  checkCommand: string | null;
  /** The project's preview key pages; null when it has no preview (page checks are dropped then, 29 §7.1). */
  previewPages: readonly string[] | null;
  defaultAcceptance: Acceptance;
  acceptEachNode: boolean;
};
