import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { mkdir, realpath, rmdir } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import {
  AppError,
  BRANCH_PREFIX,
  BRANCH_SLUG_MAX,
  ErrorCode,
  toSlug,
  transition,
  WorktreeEvent,
  WorktreeStatus,
  worktreeMachine,
} from '@aw/shared';
import type { Clock } from '../../core/clock.ts';
import type { Db } from '../../core/db/database.ts';
import type { Logger } from '../../core/logger.ts';
import {
  branchExists,
  checkoutIdentity,
  gitFailure,
  listWorktrees,
  matchesLinkedCheckout,
  type RepoLocks,
  registeredCheckoutIdentity,
  resolveCommit,
  runGit,
} from '../git/index.ts';
import type { ProjectsService } from '../projects/index.ts';
import type { SettingsService } from '../settings/index.ts';
import {
  comparisonSnapshotPath,
  isCurrentCheckout as matchesCheckout,
  type RecoveryAccess,
  recoverIdentities,
  assertCurrentCheckout as requireCheckout,
  type TaskCheckout,
} from './worktrees.identity.ts';
import { createWorktreesRepo, type Worktree } from './worktrees.repo.ts';

export type WorktreesServiceDeps = {
  db: Db;
  clock: Clock;
  log: Logger;
  locks: RepoLocks;
  settings: SettingsService;
  projects: Pick<ProjectsService, 'getRepository'>;
  taskCheckouts: (ids: readonly string[]) => ReadonlyMap<string, TaskCheckout>;
  dataDir: string;
};

export type CreateWorktreeInput = {
  taskId: string;
  taskKey: string;
  title: string;
  projectId: string;
  projectSlug: string;
  repoPath: string;
  baseBranch: string;
  /** Where the branch starts when not at the base branch: a merge task's source (27 §3.6). */
  startPoint?: string;
  snapshot?: { repoPath: string; commit: string };
};

/** `aw/<taskKey>-<slug>`; titles without ASCII letters or digits give just `aw/<taskKey>` (08 §4.1). */
export function branchName(taskKey: string, title: string): string {
  const slug = toSlug(title, BRANCH_SLUG_MAX);
  return `${BRANCH_PREFIX}${taskKey}${slug === '' ? '' : `-${slug}`}`;
}

const messageOf = (err: AppError) => {
  const stderr = err.details?.stderr;
  return typeof stderr === 'string' && stderr !== '' ? stderr : err.message;
};

/** One worktree and branch per task (D08, D20); refs and the worktree list change only under the repository lock. */
export function createWorktreesService({
  db,
  clock,
  log,
  locks,
  settings,
  projects,
  taskCheckouts,
  dataDir,
}: WorktreesServiceDeps) {
  const repo = createWorktreesRepo(db);
  /** Modules above stop what runs in a worktree before it goes (a page preview): running processes hold its files. */
  const beforeRemove = new Set<(worktree: Worktree) => Promise<void>>();

  function mustFind(id: string): Worktree {
    const worktree = repo.find(id);
    if (worktree === undefined) throw new Error(`Worktree ${id} disappeared`);
    return worktree;
  }

  const expected = (row: Worktree) => taskCheckouts([row.taskId]).get(row.taskId);

  function readyByTask(taskId: string, projectId?: string) {
    const row = repo.findByTask(taskId);
    if (row?.status !== WorktreeStatus.Ready || (projectId !== undefined && row.projectId !== projectId))
      return undefined;
    requireCheckout(row, expected(row));
    return row;
  }

  /** 排队、校验、等待仓库锁期间可能发生释放或恢复，不能只看旧行和原路径。 */
  function assertCurrentCheckout(row: Worktree) {
    const current = readyByTask(row.taskId, row.projectId);
    if (
      !current ||
      current.id !== row.id ||
      current.identity !== row.identity ||
      current.oldIdentity !== row.oldIdentity ||
      current.path !== row.path ||
      current.branch !== row.branch
    )
      throw new AppError(ErrorCode.AssistantWorkspaceUnavailable, 'The task checkout changed', { taskId: row.taskId });
  }

  function assertTaskDirectory(taskId: string, directory: string) {
    if (readyByTask(taskId)?.path !== directory)
      throw new AppError(ErrorCode.AssistantWorkspaceUnavailable, 'The task checkout is no longer active', { taskId });
  }

  function move(worktree: Worktree, event: WorktreeEvent, changes: { error?: string; removedAt?: number | null } = {}) {
    const to = transition(worktreeMachine, worktree.status, event);
    const identity = event === WorktreeEvent.Created ? checkoutIdentity(worktree.path) : undefined;
    if (identity === null)
      throw new AppError(ErrorCode.WorktreeCreateFailed, 'Missing worktree registration', { path: worktree.path });
    repo.updateStatus(worktree.id, worktree.status, to, { ...changes, ...(identity && { identity }) });
    log.info({ taskId: worktree.taskId, from: worktree.status, to, event }, 'worktree transition');
    return mustFind(worktree.id);
  }

  function assertIdentity(path: string, expected: string | null) {
    if (existsSync(path) && (!expected || checkoutIdentity(path) !== expected)) {
      throw new AppError(ErrorCode.AssistantWorkspaceUnavailable, 'The registered checkout was replaced', { path });
    }
  }
  function assertRemovalTarget(cwd: string, worktree: Worktree, registered: string | null = worktree.branch) {
    assertIdentity(worktree.path, worktree.identity);
    if (!existsSync(worktree.path)) return;
    if (registered !== worktree.branch)
      throw new AppError(ErrorCode.GitBranchInUse, 'The task is no longer on its registered branch', {
        path: worktree.path,
        branch: worktree.branch,
      });
    if (!matchesLinkedCheckout(cwd, worktree.path, { branch: worktree.branch }))
      throw new AppError(ErrorCode.AssistantWorkspaceUnavailable, 'The task checkout changed', { path: worktree.path });
  }
  async function removeCheckout(cwd: string, row: Worktree, protectChanges?: () => Promise<void>) {
    const { path } = row;
    if (!protectChanges && !existsSync(path)) {
      await runGit(['worktree', 'prune'], { cwd });
      return;
    }
    if (protectChanges) {
      await protectChanges();
      assertRemovalTarget(cwd, row);
      const args = ['worktree', 'remove', path];
      const result = await runGit(args, { cwd, okExitCodes: [0, 128] });
      if (result.exitCode === 0) return;
      // Git 对已初始化子模块即使干净也拒绝常规移除。只处理此项限制，其他失败不重试。
      if (result.stderr.trim() !== 'fatal: working trees containing submodules cannot be moved or removed')
        throw gitFailure(args, result);

      assertRemovalTarget(cwd, row);
      // 子模块自己的引用库也会被移除。逐个检查未推送的引用（含 stash）和用户文件。
      // foreach 只执行固定的 Git 命令，目录名和分支名均不参与拼接。
      const modules = await runGit(
        [
          'submodule',
          'foreach',
          '--quiet',
          '--recursive',
          'git --no-optional-locks status --porcelain -z --untracked-files=all --ignore-submodules=none && git rev-list -1 --all --not --remotes HEAD',
        ],
        { cwd: path },
      );
      const files = await runGit(
        ['--no-optional-locks', 'status', '--porcelain', '-z', '--untracked-files=all', '--ignore-submodules=none'],
        { cwd: path },
      );
      if (modules.stdout || files.stdout)
        throw new AppError(ErrorCode.WorktreeDirty, 'The delivered worktree or its submodules have local changes', {
          path,
        });
      await protectChanges();
      assertRemovalTarget(cwd, row);
    }
    await runGit(['worktree', 'remove', '--force', path], { cwd });
  }

  async function removeSnapshot(worktree: Worktree, revalidate?: () => Promise<void>): Promise<void> {
    const cwd = worktree.oldRepoPath;
    if (cwd === null) return;
    const path = comparisonSnapshotPath(worktree);
    const stamp = worktree.oldIdentity;
    await locks.run(cwd, async () => {
      const registered = (await listWorktrees(cwd)).find((entry) => entry.path === path);
      await revalidate?.();
      if (registered) {
        assertIdentity(path, stamp);
        if (registered.branch !== null)
          throw new AppError(ErrorCode.GitBranchInUse, 'Comparison tree is no longer detached', { path });
        const task = expected(worktree);
        if (existsSync(path) && (!task || !matchesLinkedCheckout(cwd, path, { detached: task.oldCommit })))
          throw new AppError(ErrorCode.AssistantWorkspaceUnavailable, 'The comparison checkout changed', { path });
        await runGit(['worktree', 'remove', '--force', path], { cwd });
      } else if (existsSync(path)) {
        // 尚未完成 Git 注册的目录只应为空。保留后来写入的任何内容。
        try {
          await rmdir(path);
        } catch (error) {
          throw new AppError(ErrorCode.GitCommandFailed, 'Could not remove an incomplete comparison directory', {
            path,
            cause: String(error),
          });
        }
      }
    });
  }

  async function addSnapshot(
    worktree: Worktree,
    snapshot: NonNullable<CreateWorktreeInput['snapshot']>,
  ): Promise<void> {
    const { repoPath: cwd, commit } = snapshot;
    const path = comparisonSnapshotPath(worktree);
    await locks.run(cwd, async () => {
      if ((await listWorktrees(cwd)).some((entry) => entry.path === path)) {
        throw new AppError(ErrorCode.WorktreeCreateFailed, 'Comparison directory is already registered', { path });
      }
      try {
        await mkdir(path);
      } catch (error) {
        throw new AppError(ErrorCode.WorktreeCreateFailed, 'Could not reserve the comparison directory', {
          path,
          cause: String(error),
        });
      }
      // 清理由独占建立的目录授权；同一个提交或预先存在的路径都不证明归属。
      repo.recordComparisonDirectory(worktree.id, cwd);
      await runGit(['worktree', 'add', '--detach', path, commit], { cwd });
      const stamp = checkoutIdentity(path);
      if (!stamp) throw new AppError(ErrorCode.WorktreeCreateFailed, 'Missing comparison checkout', { path });
      repo.recordComparisonDirectory(worktree.id, cwd, stamp);
    });
  }

  async function remove(
    worktree: Worktree,
    options: {
      repoPath: string;
      deleteBranch: boolean;
      revalidate?: () => Promise<void>;
      /** 代码交付完成后再检查来源，保留结束命令或用户刚写入的内容。 */
      protectChanges?: () => Promise<void>;
    },
  ): Promise<void> {
    const removing = move(worktree, WorktreeEvent.Remove);
    try {
      for (const listener of beforeRemove) await listener(removing);
      if (removing.oldRepoPath) assertRemovalTarget(options.repoPath, worktree);
      await removeSnapshot(removing, options.revalidate);
      await locks.run(options.repoPath, async () => {
        const cwd = options.repoPath;
        const registered = (await listWorktrees(cwd)).find((entry) => entry.path === removing.path);
        await options.revalidate?.();
        assertRemovalTarget(cwd, worktree, registered?.branch ?? null);
        await removeCheckout(cwd, removing, options.protectChanges);
        if (options.deleteBranch && (await branchExists(cwd, removing.branch))) {
          await runGit(['branch', '-D', removing.branch], { cwd });
        }
      });
    } catch (err) {
      move(removing, WorktreeEvent.RemoveFailed, { error: err instanceof AppError ? messageOf(err) : String(err) });
      throw err;
    }
    move(removing, WorktreeEvent.Removed, { removedAt: clock.now() });
  }

  return {
    async recover(access: RecoveryAccess) {
      await recoverIdentities(repo, access, log, taskCheckouts);
      for (const worktree of repo.listByStatus(WorktreeStatus.Removing)) {
        move(worktree, WorktreeEvent.RemoveFailed, { error: 'Worktree removal was interrupted' });
      }
    },
    onBeforeRemove(listener: (worktree: Worktree) => Promise<void>): () => void {
      beforeRemove.add(listener);
      return () => beforeRemove.delete(listener);
    },
    currentByTasks(taskIds: readonly string[]) {
      const checkouts = taskCheckouts(taskIds);
      return repo
        .listByTasks(taskIds)
        .filter((row) => row.status === WorktreeStatus.Ready && matchesCheckout(row, checkouts.get(row.taskId)));
    },
    taskAt: repo.taskAt,
    owns: (path: string) =>
      repo.owns(path) ||
      (path.endsWith('-old') && repo.comparisonSources().some((row) => comparisonSnapshotPath(row) === path)),
    // 详情保留登记记录。只有使用任务文件或运行命令时才检查磁盘上的当前身份。
    findByTask: (taskId: string): Worktree | undefined => repo.findByTask(taskId),
    isCurrentCheckout: (row: Worktree) => matchesCheckout(row, expected(row)),
    assertCurrentCheckout,
    readyByTask,
    assertTaskDirectory,
    /** 交付取得仓库锁后，由 Git 从仓库和工作树两端核实本次任务的登记。 */
    async verifyDelivery(worktree: Worktree) {
      const { taskId, path, branch, identity, projectId } = worktree;
      const repoPath = projects.getRepository(projectId).repoPath;
      const registered = await registeredCheckoutIdentity(repoPath, path, branch);
      assertCurrentCheckout(worktree);
      if (!registered || registered !== identity)
        throw new AppError(ErrorCode.AssistantWorkspaceUnavailable, 'The task checkout changed during delivery', {
          taskId,
        });
    },
    listByProject: (projectId: string): Worktree[] => repo.listByProject(projectId),

    /** `<root>/<projectSlug>/<taskKey>` on a new branch from the base branch's current commit. */
    async create(input: CreateWorktreeInput): Promise<Worktree> {
      const root = settings.get('worktree.rootDir') ?? join(dataDir, 'worktrees');
      const parent = join(root, input.projectSlug);
      const branch = branchName(input.taskKey, input.title);
      // Stored with symlinks resolved, as git reports it (`git worktree list`), so the two can be matched.
      await mkdir(parent, { recursive: true });
      const path = join(await realpath(parent), input.taskKey);
      // OpenCode 将星号和问号作为通配符，并将反斜杠视为路径分隔符。
      if (input.snapshot !== undefined && (/[*?]/.test(path) || (sep === '/' && path.includes('\\')))) {
        throw new AppError(
          ErrorCode.WorktreeCreateFailed,
          'The snapshot path needs literal OpenCode permission matching',
          {
            path: comparisonSnapshotPath({ path, taskId: input.taskId }),
          },
        );
      }
      const cwd = input.repoPath;
      const start = input.startPoint ?? `refs/heads/${input.baseBranch}`;
      const id = randomUUID();
      const register = async () => {
        const commit = await resolveCommit(cwd, start);
        repo.insert({
          id,
          projectId: input.projectId,
          taskId: input.taskId,
          path,
          branch,
          oldRepoPath: null,
          identity: null,
          oldIdentity: null,
          baseCommit: commit,
          status: WorktreeStatus.Creating,
          error: null,
          createdAt: clock.now(),
          removedAt: null,
        });
        return commit;
      };
      const addPrimary = (commit: string) => runGit(['worktree', 'add', '-b', branch, path, commit], { cwd });
      try {
        if (input.snapshot === undefined) {
          await locks.run(cwd, async () => addPrimary(await register()));
        } else {
          const commit = await locks.run(cwd, register);
          await addSnapshot(mustFind(id), input.snapshot);
          await locks.run(cwd, () => addPrimary(commit));
        }
      } catch (err) {
        if (!(err instanceof AppError)) throw err;
        const failed = repo.find(id);
        if (failed === undefined) throw err;
        move(failed, WorktreeEvent.CreateFailed, { error: messageOf(err) });
        if (err.code === ErrorCode.WorktreeCreateFailed) throw err;
        throw new AppError(ErrorCode.WorktreeCreateFailed, 'git worktree add failed', {
          path,
          branch,
          ...err.details,
        });
      }
      return move(mustFind(id), WorktreeEvent.Created);
    },

    remove,

    /**
     * Brings a removed worktree back at its path on its kept branch (21 §4.2): a task delivered as a pull request
     * is revised again. The record stays the task's one worktree.
     */
    async restore(
      worktree: Worktree,
      repoPath: string,
      synchronize: (beforeUpdate: () => Promise<void>) => Promise<void>,
    ): Promise<Worktree> {
      return locks.run(repoPath, async () => {
        const { branch, path, taskId } = worktree;
        // PR 等待期间保留分支可能已被用户检出，原目录也可能已有他用。update-ref 不会自行保护这些检出。
        const assertAvailable = async () => {
          const current = repo.findByTask(taskId);
          if (
            current?.id !== worktree.id ||
            current.path !== path ||
            current.branch !== branch ||
            projects.getRepository(current.projectId).repoPath !== repoPath
          )
            throw new AppError(ErrorCode.AssistantWorkspaceUnavailable, 'The task registration changed', { taskId });
          transition(worktreeMachine, current.status, WorktreeEvent.Restore);
          const registered = await listWorktrees(repoPath);
          const holder = registered.find((row) => row.branch === branch);
          if (holder)
            throw new AppError(ErrorCode.GitBranchInUse, 'The retained branch is already checked out', {
              branch,
              path: holder.path,
            });
          const parent = dirname(path);
          if (
            registered.some((row) => row.path === path) ||
            lstatSync(path, { throwIfNoEntry: false }) ||
            (existsSync(parent) && realpathSync(parent) !== parent)
          )
            throw new AppError(ErrorCode.AssistantWorkspaceUnavailable, 'The task directory is no longer available', {
              taskId,
            });
        };
        await assertAvailable();
        await synchronize(assertAvailable);
        await assertAvailable();
        const creating = move(worktree, WorktreeEvent.Restore, { removedAt: null });
        try {
          await runGit(['worktree', 'add', creating.path, creating.branch], { cwd: repoPath });
        } catch (err) {
          if (!(err instanceof AppError)) throw err;
          move(creating, WorktreeEvent.CreateFailed, { error: messageOf(err) });
          throw new AppError(ErrorCode.WorktreeCreateFailed, 'git worktree add failed', {
            path: creating.path,
            branch: creating.branch,
            ...err.details,
          });
        }
        return move(creating, WorktreeEvent.Created);
      });
    },

    /** 创建失败时记录的只是预定路径和分支。重试保留现场，由 git 自己检查名称占用。 */
    async recoverPreparation(worktree: Worktree, repoPath: string): Promise<Worktree | undefined> {
      if (worktree.status === WorktreeStatus.Ready) {
        assertCurrentCheckout(worktree);
        return worktree;
      }
      if (worktree.status === WorktreeStatus.Creating) {
        const ready = await locks.run(repoPath, async () => {
          const registered = (await listWorktrees(repoPath)).find((entry) => entry.path === worktree.path);
          return (
            registered?.branch === worktree.branch && !registered.prunable && registered.commit === worktree.baseCommit
          );
        });
        if (ready) return move(worktree, WorktreeEvent.Created);
      }
      await removeSnapshot(worktree);
      repo.delete(worktree.id);
      return undefined;
    },
  };
}
export type WorktreesService = ReturnType<typeof createWorktreesService>;
