import {
  AppError,
  type DevelopmentWorkspaceKind,
  ErrorCode,
  type FileDiffDTO,
  type GitBranchDTO,
  type GitChangesDTO,
  GitCheckoutKind,
  type GitCheckoutTarget,
  type GitCommitDetailDTO,
  type GitCommitDTO,
  type GitFileDTO,
  type GitStatusDTO,
  type GitTreeEntryDTO,
  type GitWorktreeDTO,
  isTerminalState,
  taskMachine,
  WorktreeStatus,
} from '@aw/shared';
import type { Logger } from '../../core/logger.ts';
import type { OperationExecution } from '../../core/operations/operations.ts';
import {
  beforeArgs,
  diffChangeFile,
  diffCommits,
  diffCommitsFile,
  diffStaged,
  diffUnstaged,
  distance,
  fetchAll,
  type GitNetwork,
  type LogFilter,
  limitDiff,
  listBranches,
  listWorktrees,
  originEnv,
  type RepoLocks,
  type ResolveCheckout,
  readCommit,
  readFetchedAt,
  readFile,
  readIdentity,
  readLog,
  readOperation,
  readStatus,
  readTree,
  runGit,
  unmergedFiles,
} from '../git/index.ts';
import type { ProjectsService } from '../projects/index.ts';
import type { Task, TasksService } from '../tasks/index.ts';
import type { WorktreesService } from '../worktrees/index.ts';

export type RepositoryServiceDeps = {
  resolveCheckout: ResolveCheckout;
  acquireWrite(directory: string, ownerId?: string): () => void;
  choices(
    projectId: string,
    listed?: Awaited<ReturnType<typeof listWorktrees>>,
  ): Promise<
    { workspaceId: string; kind: DevelopmentWorkspaceKind; directory: string; branch: string | null; busy: boolean }[]
  >;
  projects: ProjectsService;
  tasks: TasksService;
  worktrees: WorktreesService;
  locks: RepoLocks;
  log: Logger;
  /** The app's CA and proxy for reaching remotes (D175). */
  gitNetwork: () => Promise<GitNetwork>;
};

const taskRef = (task: Task) => ({ id: task.id, key: task.key, status: task.status });

/** The commit `search` abbreviates, when it is a SHA prefix of a commit reachable from `ref`. */
async function commitOnRef(
  repo: string,
  ref: string,
  search: string,
  before: number | undefined,
): Promise<GitCommitDTO | undefined> {
  if (!/^[0-9a-f]{4,64}$/i.test(search)) return undefined;
  const sha = await runGit(['rev-parse', '--verify', '--quiet', `${search}^{commit}`], {
    cwd: repo,
    okExitCodes: [0, 1, 128],
  });
  if (sha.exitCode !== 0) return undefined;
  const commit = sha.stdout.trim();
  // With a time, only the commits the log itself would list: the ref's first-parent history before it.
  const reachable =
    before === undefined
      ? (await runGit(['merge-base', '--is-ancestor', commit, ref], { cwd: repo, okExitCodes: [0, 1] })).exitCode === 0
      : (await runGit(['rev-list', ...beforeArgs(before), '--end-of-options', ref, '--'], { cwd: repo })).stdout
          .split('\n')
          .includes(commit);
  return reachable ? (await readLog(repo, commit, 1, 0))[0] : undefined;
}

/** The Git console (11 §8): what the project repository holds, read with machine formats (06 §2.3). */
export function createRepositoryService({
  projects,
  tasks,
  worktrees,
  locks,
  log,
  gitNetwork,
  resolveCheckout,
  choices,
}: RepositoryServiceDeps) {
  const repoOf = (projectId: string) => projects.getRepository(projectId).repoPath;

  async function directory({ id, checkout }: GitCheckoutTarget) {
    return (await resolveCheckout(id, checkout?.kind === GitCheckoutKind.Workspace ? checkout.workspaceId : undefined))
      .directory;
  }
  /** Refs and paths come from the user: one that names nothing is a 404, not a failed git command. */
  async function resolveObject(repo: string, object: string) {
    const { exitCode, stdout } = await runGit(['rev-parse', '--verify', '--quiet', '--end-of-options', object], {
      cwd: repo,
      okExitCodes: [0, 1, 128],
    });
    if (exitCode !== 0) throw new AppError(ErrorCode.NotFound, `${object} does not exist`, { object });
    return stdout.trim();
  }

  function pruneTargets(projectId: string) {
    const finished = new Set(
      tasks
        .listByProject(projectId)
        .filter((t) => isTerminalState(taskMachine, t.status))
        .map((t) => t.id),
    );
    return worktrees
      .listByProject(projectId)
      .filter(
        (w) => finished.has(w.taskId) && (w.status === WorktreeStatus.Ready || w.status === WorktreeStatus.Error),
      );
  }

  async function worktreeList(projectId: string): Promise<GitWorktreeDTO[]> {
    const project = projects.getRepository(projectId);
    const records = worktrees.listByProject(projectId);
    const byTask = new Map(tasks.listByProject(projectId).map((t) => [t.id, t]));
    const listed = await listWorktrees(project.repoPath);
    const registered = await choices(projectId, listed);
    return Promise.all(
      listed.map(async (wt, index) => {
        const record = records.find((r) => r.path === wt.path && r.status !== WorktreeStatus.Removed);
        const task = record === undefined ? undefined : byTask.get(record.taskId);
        const away = wt.prunable;
        const ahead =
          away || wt.branch === null ? null : await distance(project.repoPath, project.defaultBranch, wt.branch);
        const selectable = registered.filter((w) => w.directory === wt.path);
        return {
          ...(selectable.length && {
            workspaces: selectable.map(({ workspaceId, kind, busy }) => ({ workspaceId, kind, busy })),
          }),
          path: wt.path,
          main: index === 0,
          branch: wt.branch,
          commit: wt.commit,
          locked: wt.locked,
          prunable: wt.prunable,
          dirty: away ? null : !(await readStatus(wt.path)).clean,
          ahead: ahead?.ahead ?? null,
          behind: ahead?.behind ?? null,
          managed: record !== undefined,
          task: task === undefined ? null : taskRef(task),
        };
      }),
    );
  }

  return {
    /** The selected worktree (27 §6.2): branch, changes, an unfinished operation, who commits, when last fetched. */
    async status(target: GitCheckoutTarget): Promise<GitStatusDTO> {
      const repo = await directory(target);
      const [status, operation, identity, fetchedAt] = await Promise.all([
        readStatus(repo),
        readOperation(repo),
        readIdentity(repo),
        readFetchedAt(repo),
      ]);
      return { ...status, operation, identity, fetchedAt };
    },

    async changes(target: GitCheckoutTarget): Promise<GitChangesDTO> {
      const repo = await directory(target);
      const [staged, unstaged, conflicted] = await Promise.all([
        diffStaged(repo),
        diffUnstaged(repo),
        unmergedFiles(repo),
      ]);
      // git also compares an unmerged path's worktree with one side of the conflict; it is a conflict, not a change.
      return { staged, unstaged: unstaged.filter((f) => !conflicted.includes(f.path)), conflicted };
    },

    async changeFile(target: GitCheckoutTarget, path: string, staged: boolean): Promise<FileDiffDTO> {
      return limitDiff(path, await diffChangeFile(await directory(target), path, staged));
    },

    async branches(target: GitCheckoutTarget): Promise<GitBranchDTO[]> {
      const byBranch = new Map(
        tasks.listByProject(target.id).flatMap((t) => (t.branch === null ? [] : [[t.branch, taskRef(t)] as const])),
      );
      return (await listBranches(await directory(target))).map((b) => ({
        ...b,
        task: b.remote ? null : (byBranch.get(b.name) ?? null),
      }));
    },

    /**
     * Pages are offsets into the log: the cursor is the number of commits already shown. A search that is a SHA
     * prefix of a commit on `ref` finds that commit (27 §6.2).
     */
    async log(
      target: GitCheckoutTarget,
      ref: string,
      limit: number,
      cursor: string | undefined,
      filter: LogFilter = {},
    ): Promise<{ items: GitCommitDTO[]; nextCursor: string | null }> {
      const repo = await directory(target);
      const [offset, pinned] = (cursor ?? '0').split(':').reverse();
      const start = pinned ?? ref;
      const sha = await resolveObject(repo, `${start}^{commit}`);
      const skip = Number(offset);
      if (filter.search !== undefined && skip === 0) {
        const bySha = await commitOnRef(repo, sha, filter.search, filter.before);
        if (bySha !== undefined) return { items: [bySha], nextCursor: null };
      }
      const commits = await readLog(repo, sha, limit + 1, skip, filter);
      return {
        items: commits.slice(0, limit),
        nextCursor: commits.length > limit ? `${target.checkout || pinned ? `${sha}:` : ''}${skip + limit}` : null,
      };
    },

    async commit(target: GitCheckoutTarget, sha: string, parent: number | undefined): Promise<GitCommitDetailDTO> {
      const repo = await directory(target);
      return readCommit(repo, await resolveObject(repo, `${sha}^{commit}`), parent);
    },

    // `from` may also be a tree: the empty tree a root commit is compared with.
    async diff(target: GitCheckoutTarget, from: string, to: string) {
      const repo = await directory(target);
      const [resolvedFrom, resolvedTo] = await Promise.all([
        resolveObject(repo, `${from}^{}`),
        resolveObject(repo, `${to}^{}`),
      ]);
      return { base: from, resolvedFrom, resolvedTo, files: await diffCommits(repo, resolvedFrom, resolvedTo) };
    },

    async diffFile(target: GitCheckoutTarget, from: string, to: string, path: string): Promise<FileDiffDTO> {
      const repo = await directory(target);
      const [left, right] = await Promise.all([
        resolveObject(repo, `${from}^{tree}`),
        resolveObject(repo, `${to}^{tree}`),
      ]);
      return limitDiff(path, await diffCommitsFile(repo, left, right, path));
    },

    async tree(target: GitCheckoutTarget, ref: string, path: string): Promise<GitTreeEntryDTO[]> {
      const repo = await directory(target);
      const dir = path.replace(/^\/+|\/+$/g, '');
      const tree = await resolveObject(repo, `${ref}^{tree}`);
      await resolveObject(repo, `${tree}:${dir}`);
      return readTree(repo, tree, dir);
    },

    async file(target: GitCheckoutTarget, ref: string, path: string): Promise<GitFileDTO> {
      const repo = await directory(target);
      const tree = await resolveObject(repo, `${ref}^{tree}`);
      await resolveObject(repo, `${tree}:${path}`);
      return readFile(repo, tree, path);
    },

    async fetch(projectId: string, execution?: OperationExecution): Promise<void> {
      const repo = repoOf(projectId);
      const env = originEnv(await gitNetwork());
      await locks.run(repo, async () => {
        await execution?.revalidate();
        await fetchAll(repo, env);
      });
    },

    worktrees: worktreeList,
    pruneTargets,

    /**
     * Worktrees of finished tasks whose removal did not happen (or failed) are removed, keeping their branches; then
     * git forgets worktrees whose directories are gone (11 §8).
     */
    async prune(projectId: string, execution?: OperationExecution): Promise<GitWorktreeDTO[]> {
      const { repoPath } = projects.getRepository(projectId);
      const leftovers = pruneTargets(projectId);
      await execution?.revalidate();
      for (const worktree of leftovers) {
        await execution?.revalidate();
        await worktrees.remove(worktree, {
          repoPath,
          deleteBranch: false,
          ...(execution && { revalidate: execution.revalidate }),
        });
        log.info({ taskId: worktree.taskId, path: worktree.path }, 'leftover worktree removed');
      }
      await locks.run(repoPath, async () => {
        await execution?.revalidate();
        await runGit(['worktree', 'prune'], { cwd: repoPath });
      });
      return worktreeList(projectId);
    },
  };
}
export type RepositoryService = ReturnType<typeof createRepositoryService>;
