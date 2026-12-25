import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  AppError,
  ErrorCode,
  type FunctionalTestLaunch,
  type FunctionalTestLaunchDiagnostics,
  type Preview,
  PreviewEvent,
  PreviewState,
  type PreviewTrial,
  type ProjectPreview,
  previewMachine,
  ServerEventType,
  transition,
  WorktreeStatus,
} from '@aw/shared';
import type { Clock } from '../../core/clock.ts';
import type { EventBus } from '../../core/event-bus.ts';
import type { Logger } from '../../core/logger.ts';
import { checkoutIdentity, locateShell } from '../git/index.ts';
import { inferTaskFrontendPreview, type ProjectsService } from '../projects/index.ts';
import type { SettingsService } from '../settings/index.ts';
import type { Worktree, WorktreesService } from '../worktrees/index.ts';
import { launchDiagnostics } from './previews.launch-diagnostics.ts';
import {
  createPreviewLog,
  type LaunchInput,
  launchPreview,
  type PreviewLog,
  type RunningPreview,
  setUpPreview,
} from './previews.process.ts';
import { type ResolvedTestLaunch, resolveTestLaunch, type TestLaunchEvidence } from './previews.test-launch.ts';

export type PreviewsServiceDeps = {
  clock: Clock;
  log: Logger;
  events: EventBus;
  env: NodeJS.ProcessEnv;
  settings: SettingsService;
  projects: ProjectsService;
  isFrontend?: (taskId: string) => boolean;
  acquireWrite(directory: string): () => void;
  worktrees: WorktreesService;
  dataDir: string;
};

/** One task worktree's preview, in memory only (29 §4.2). */
type Entry = {
  taskId: string;
  state: PreviewState;
  log: PreviewLog | null;
  process: RunningPreview | null;
  starting: Promise<Preview> | null;
  abort: AbortController;
  /** Browser tabs using the preview; it may stop for idleness or make room only without any. */
  leases: number;
  idleSince: number;
  cancelIdle: () => void;
  evidence: TestLaunchEvidence | undefined;
  launchDetails: PreviewLaunchDetails | undefined;
};

type PreviewLaunchDetails = {
  command: string;
  readyUrl: string;
  readyStatus?: number;
  evidence?: TestLaunchEvidence;
  diagnostics?: FunctionalTestLaunchDiagnostics;
};

type PreviewLaunch = { directory: string; preview: ProjectPreview };

const ACTIVE: readonly PreviewState[] = [PreviewState.Starting, PreviewState.Running];

export function createPreviewsService({
  acquireWrite,
  clock,
  log,
  events,
  env,
  settings,
  projects,
  isFrontend = () => false,
  worktrees,
  dataDir,
}: PreviewsServiceDeps) {
  const entries = new Map<string, Entry>();
  /** 成功执行过的安装命令，按工作区及安装目录、命令区分。 */
  const setUp = new Map<string, Set<string>>();
  /** Tasks whose preview became ready at least once since the app started (29 §7.4). */
  const ran = new Set<string>();
  /** Page checks waiting for room under the limit (29 §4.4); woken when a preview stops or a tab lets go of one. */
  const waiting = new Set<() => void>();
  const wake = () => {
    for (const resume of waiting) resume();
    waiting.clear();
  };

  function toPreview(taskId: string, entry: Entry | undefined): Preview {
    return {
      taskId,
      state: entry?.state ?? PreviewState.Stopped,
      url: entry?.process === null || entry?.process === undefined ? null : `http://127.0.0.1:${entry.process.port}`,
      logTail: entry?.log?.tail() ?? '',
    };
  }

  function move(entry: Entry, event: PreviewEvent): void {
    const to = transition(previewMachine, entry.state, event);
    log.info({ taskId: entry.taskId, from: entry.state, to, event }, 'preview transition');
    entry.state = to;
    if (to === PreviewState.Stopped || to === PreviewState.Failed) wake();
    events.publish({ type: ServerEventType.PreviewUpdated, data: toPreview(entry.taskId, entry) });
  }

  function scheduleIdle(entry: Entry): void {
    entry.cancelIdle();
    if (entry.state !== PreviewState.Running || entry.leases > 0) return;
    entry.idleSince = clock.now();
    entry.cancelIdle = clock.schedule(settings.get('preview.idleMinutes') * 60_000, () => {
      stop(entry.taskId).catch((err: unknown) => log.error({ err, taskId: entry.taskId }, 'idle preview stop failed'));
    });
  }

  /** Resolves when room may have freed up, or when `signal` aborts. */
  const room = (signal: AbortSignal) =>
    new Promise<void>((resolve) => {
      const resume = () => {
        signal.removeEventListener('abort', resume);
        waiting.delete(resume);
        resolve();
      };
      waiting.add(resume);
      signal.addEventListener('abort', resume, { once: true });
    });

  /**
   * Under `preview.maxRunning` (29 §4.4): the longest-idle preview without tabs stops to make room. When every one
   * is in use, `queue` waits for room (a page check) until it aborts; otherwise PREVIEW_LIMIT_REACHED.
   */
  const activeOthers = (taskId: string) =>
    [...entries.values()].filter((e) => e.taskId !== taskId && ACTIVE.includes(e.state));

  async function makeRoom(taskId: string, queue: AbortSignal | undefined): Promise<void> {
    for (;;) {
      const active = activeOthers(taskId);
      if (active.length < settings.get('preview.maxRunning')) return;
      const idle = active
        .filter((e) => e.state === PreviewState.Running && e.leases === 0)
        .sort((a, b) => a.idleSince - b.idleSince)[0];
      if (idle !== undefined) {
        await stop(idle.taskId);
        return;
      }
      if (queue === undefined) {
        throw new AppError(ErrorCode.PreviewLimitReached, 'Every running preview is in use', {
          maxRunning: settings.get('preview.maxRunning'),
          taskIds: active.map((e) => e.taskId),
        });
      }
      queue.throwIfAborted();
      await room(queue);
    }
  }

  async function launch(
    entry: Entry,
    worktree: Worktree,
    config: PreviewLaunch | ResolvedTestLaunch,
    filterLog?: (text: string) => string,
  ): Promise<Preview> {
    const worktreePath = worktree.path;
    const taskRuns = join(dataDir, 'runs', entry.taskId);
    mkdirSync(taskRuns, { recursive: true });
    entry.log?.close();
    const previewLog = createPreviewLog(join(taskRuns, 'preview.log'), filterLog);
    entry.log = previewLog;
    try {
      const explicit = 'evidence' in config;
      const beforeRun: string[] = [];
      let diagnostics: FunctionalTestLaunchDiagnostics | undefined;
      const input: LaunchInput = {
        directory: config.directory,
        // 排队、分配端口和安装依赖都可能跨过一次销毁或替换。每次真正启动命令前核对同一份登记。
        assertCheckout() {
          const current = readyWorktree(entry.taskId);
          if (current.id !== worktree.id || current.identity !== worktree.identity)
            throw new AppError(ErrorCode.AssistantWorkspaceUnavailable, 'The preview checkout changed');
        },
        config: explicit
          ? {
              readyPath: config.evidence.readyPath,
              command(port) {
                const command = config.command(port);
                diagnostics = launchDiagnostics(config, config.proposal, command.args, { beforeRun });
                return command;
              },
            }
          : config.preview,
        shell: await locateShell(env),
        env: explicit ? config.env : env,
        clock,
        log: previewLog,
        onLaunch(details) {
          entry.launchDetails = {
            ...details,
            ...(explicit ? { evidence: config.evidence } : {}),
            ...(diagnostics === undefined ? {} : { diagnostics }),
          };
        },
        onProbe(status) {
          // 保持同一个描述对象，租约使用其身份识别服务是否被替换。
          if (entry.launchDetails !== undefined) entry.launchDetails.readyStatus = status;
        },
        signal: entry.abort.signal,
      };
      const setup = explicit ? config.setup : (config.preview.setupCommand ?? undefined);
      const setupKeys = setUp.get(worktreePath) ?? new Set<string>();
      if (setup !== undefined) {
        const key = JSON.stringify([config.directory, setup]);
        if (!setupKeys.has(key)) {
          beforeRun.push('install_dependencies');
          await setUpPreview(setup, input);
          setupKeys.add(key);
          setUp.set(worktreePath, setupKeys);
        } else beforeRun.push('reuse_installed_dependencies');
      }
      if (explicit && config.prepare !== undefined) {
        beforeRun.push(config.evidence.manager === 'gradle' ? 'gradle_classes' : 'maven_compile');
        await config.prepare((command) => setUpPreview(command, input));
      }
      const running = await launchPreview(input);
      if (entry.state !== PreviewState.Starting) {
        // Stopped the moment it became ready: the stop could not end a process it did not have yet.
        await running.stop();
        throw new AppError(ErrorCode.PreviewStartFailed, 'Stopped while starting', { logTail: previewLog.tail() });
      }
      entry.process = running;
      ran.add(entry.taskId);
      move(entry, PreviewEvent.Ready);
      void running.exited.then(() => {
        // Stopping moved it out of running before ending the process.
        if (entry.process !== running || entry.state !== PreviewState.Running) return;
        entry.process = null;
        entry.cancelIdle();
        move(entry, PreviewEvent.Exited);
      });
      scheduleIdle(entry);
      return toPreview(entry.taskId, entry);
    } catch (err) {
      if (entry.state === PreviewState.Starting) move(entry, PreviewEvent.Exited);
      throw err;
    }
  }

  async function stop(taskId: string): Promise<Preview> {
    const entry = entries.get(taskId);
    if (entry === undefined) return toPreview(taskId, entry);
    entry.cancelIdle();
    if (entry.state === PreviewState.Starting) {
      move(entry, PreviewEvent.Stop);
      entry.abort.abort();
      await Promise.allSettled([entry.starting]);
    } else if (entry.state === PreviewState.Running && entry.process !== null) {
      const running = entry.process;
      entry.process = null;
      move(entry, PreviewEvent.Stop);
      await running.stop();
    }
    return toPreview(taskId, entry);
  }

  // The dev server holds the worktree's files: it ends before the worktree goes (17 §3).
  worktrees.onBeforeRemove(async (worktree) => {
    await stop(worktree.taskId);
    entries.get(worktree.taskId)?.log?.close();
    entries.delete(worktree.taskId);
    setUp.delete(worktree.path);
  });

  async function resolveConfiguration(
    taskId: string,
    worktree: { projectId: string; path: string },
  ): Promise<PreviewLaunch> {
    const configured = projects.getRecord(worktree.projectId).preview;
    if (configured !== null) return { preview: configured, directory: worktree.path };
    const inferred = isFrontend(taskId) ? await inferTaskFrontendPreview(worktree.path) : null;
    if (inferred !== null) return inferred;
    throw new AppError(ErrorCode.PreviewNotConfigured, 'The project has no page preview', {
      projectId: worktree.projectId,
    });
  }

  function readyWorktree(taskId: string, baseline?: string) {
    const worktree = worktrees.readyByTask(taskId);
    if (!worktree)
      throw new AppError(ErrorCode.StateTransitionInvalid, 'The task has no worktree to preview', { taskId });
    return baseline === undefined ? worktree : { ...worktree, baseCommit: baseline };
  }

  async function configuration(taskId: string): Promise<ProjectPreview> {
    return (await resolveConfiguration(taskId, readyWorktree(taskId))).preview;
  }

  function activePreview(taskId: string, expected?: TestLaunchEvidence, fresh = false): Promise<Preview> | undefined {
    const entry = entries.get(taskId);
    if (entry === undefined || (!entry.starting && entry.state !== PreviewState.Running)) return undefined;
    if (fresh)
      throw new AppError(
        ErrorCode.PerformancePreviewActive,
        'Stop the active preview and retry performance verification',
        {
          taskId,
        },
      );
    if (expected !== undefined && !isDeepStrictEqual(expected, entry.evidence))
      throw new AppError(
        ErrorCode.StateTransitionInvalid,
        'A preview is already using a different launch configuration',
        { taskId },
      );
    return entry.starting ?? Promise.resolve(toPreview(taskId, entry));
  }

  return {
    configuration,
    isFrontend,
    async resolveTestLaunch(taskId: string, launch: FunctionalTestLaunch, baseline?: string) {
      return (await resolveTestLaunch(readyWorktree(taskId, baseline), launch, env)).evidence;
    },
    launchDetails: (taskId: string): PreviewLaunchDetails | undefined => entries.get(taskId)?.launchDetails,
    leaseCount: (taskId: string): number => entries.get(taskId)?.leases ?? 0,
    projectOf(taskId: string): string {
      const worktree = worktrees.findByTask(taskId);
      if (worktree === undefined || worktree.status !== WorktreeStatus.Ready) {
        throw new AppError(ErrorCode.StateTransitionInvalid, 'The task has no worktree to preview', { taskId });
      }
      return worktree.projectId;
    },
    get: (taskId: string): Preview => toPreview(taskId, entries.get(taskId)),

    /**
     * Whether the task's preview was ever ready since the app started: a start failing after that is the change's
     * doing, before it the environment's (29 §7.4, D116).
     */
    hasRun: (taskId: string): boolean => ran.has(taskId),

    /** The project of the task whose preview this is (its worktree's). */
    /**
     * Starts the task's preview, or joins a start in progress; resolves once it is running (29 §4.2). `queue`: wait
     * for room under the limit instead of failing (a page check, 29 §4.4).
     */
    async start(
      taskId: string,
      {
        queue,
        filterLog,
        launch: proposed,
        baseline,
      }: {
        queue?: AbortSignal;
        filterLog?: (text: string) => string;
        launch?: FunctionalTestLaunch;
        baseline?: string;
      } = {},
    ): Promise<Preview> {
      const worktree = readyWorktree(taskId, baseline);
      const fresh = baseline !== undefined && proposed === undefined;
      if (proposed === undefined) {
        const prior = activePreview(taskId, undefined, fresh);
        if (prior !== undefined) return prior;
      }
      const preview =
        proposed === undefined
          ? await resolveConfiguration(taskId, worktree)
          : await resolveTestLaunch(worktree, proposed, env);
      const evidence = 'evidence' in preview ? preview.evidence : undefined;
      const prior = activePreview(taskId, evidence, fresh);
      if (prior !== undefined) return prior;
      for (;;) {
        await makeRoom(taskId, queue);
        queue?.throwIfAborted();
        const queued = activePreview(taskId, evidence, fresh);
        if (queued !== undefined) return queued;
        if (activeOthers(taskId).length < settings.get('preview.maxRunning')) break;
      }
      const entry: Entry = entries.get(taskId) ?? {
        taskId,
        state: PreviewState.Stopped,
        log: null,
        process: null,
        starting: null,
        abort: new AbortController(),
        leases: 0,
        idleSince: clock.now(),
        cancelIdle: () => {},
        evidence: undefined,
        launchDetails: undefined,
      };
      entry.evidence = evidence;
      entry.launchDetails = undefined;
      entries.set(taskId, entry);
      move(entry, PreviewEvent.Start);
      entry.abort = new AbortController();
      const starting = launch(entry, worktree, preview, filterLog);
      entry.starting = starting;
      try {
        return await starting;
      } finally {
        entry.starting = null;
      }
    },

    stop,

    /** 仅返回检查点以来本次预览写出的日志尾部。 */
    logSince(taskId: string): () => string {
      const log = entries.get(taskId)?.log;
      if (log === undefined || log === null) return () => '';
      const start = log.position();
      return () => log.since(start);
    },

    /** A browser tab starts using the preview: it no longer stops for idleness (29 §4.2). */
    acquire(taskId: string): void {
      const entry = entries.get(taskId);
      if (entry === undefined) return;
      entry.leases += 1;
      entry.cancelIdle();
    },

    release(taskId: string): void {
      const entry = entries.get(taskId);
      if (entry === undefined) return;
      entry.leases -= 1;
      scheduleIdle(entry);
      if (entry.leases === 0) wake();
    },

    /** Starts the project's preview once in its main workspace, without the setup command, and stops it again. */
    async trial(projectId: string): Promise<PreviewTrial> {
      const project = projects.getRepository(projectId);
      if (project.preview === null) {
        throw new AppError(ErrorCode.PreviewNotConfigured, 'The project has no page preview', { projectId });
      }
      const directory = project.repoPath;
      const identity = checkoutIdentity(directory);
      const release = acquireWrite(directory);
      try {
        const trialLog = createPreviewLog(null);
        const running = await launchPreview({
          directory,
          config: project.preview,
          shell: await locateShell(env),
          env,
          clock,
          log: trialLog,
          signal: new AbortController().signal,
          assertCheckout() {
            if (
              !identity ||
              projects.getRepository(projectId).repoPath !== directory ||
              checkoutIdentity(directory) !== identity
            )
              throw new AppError(ErrorCode.AssistantWorkspaceUnavailable, 'The project checkout changed');
          },
        });
        await running.stop();
        return { url: `http://127.0.0.1:${running.port}`, logTail: trialLog.tail() };
      } finally {
        release();
      }
    },

    /** Application exit: every dev server ends with the backend. */
    async stopAll(): Promise<void> {
      await Promise.all([...entries.keys()].map((taskId) => stop(taskId)));
    },
  };
}

export type PreviewsService = ReturnType<typeof createPreviewsService>;
