import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readlinkSync, unlinkSync } from 'node:fs';
import { mkdir, realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';
import {
  AppError,
  type AssistantWorkspaceDTO,
  BRANCH_PREFIX,
  type DevelopmentProposal,
  ErrorCode,
  DevelopmentWorkspaceKind as Kind,
  type OpenDevelopmentConversation,
  DevelopmentWorkspaceStatus as Status,
} from '@aw/shared';
import type { Clock } from '../../core/clock.ts';
import type { DbExecutor } from '../../core/db/database.ts';
import {
  branchExists,
  checkoutIdentity as identity,
  isValidBranchName,
  listWorktrees,
  matchesLinkedCheckout,
  type RepoLocks,
  type ResolveCheckout,
  readStatus,
  resolveCommit,
  runGit,
} from '../git/index.ts';
import type { ProjectsService } from '../projects/index.ts';
import type { SettingsService } from '../settings/index.ts';
import { createDevelopmentAgents } from './assistant.agents.ts';
import { assistantDelegationsTable as jobs } from './assistant.collaboration.table.ts';
import { hasActiveDelegation, jobFor } from './assistant.collaboration-scope.ts';
import { assertDelegatedCheckout } from './assistant.delegation-checkout.ts';
import { createDevelopmentRepo, type WorkspaceRecord } from './assistant.development.repo.ts';
import { projectConfigSources } from './assistant.project-config.ts';
import type { Conversation } from './assistant.repo.ts';
import { workspaceOutputs } from './assistant.workspace-outputs.ts';
import { createWorkspaceWrites } from './assistant.writes.ts';

const unavailable = (id: string) =>
  new AppError(ErrorCode.AssistantWorkspaceUnavailable, 'Workspace is no longer available', { id });
const occupied = (id: string) =>
  new AppError(ErrorCode.AssistantWorkspaceBusy, 'Workspace is active or has local changes', { id });
const check = async (cwd: string) => readStatus(cwd, { readOnly: true, includeUntracked: 'all' });

/** 工作区记录里的分支与基准用于追溯创建起点。转任务默认值取本次 Git 状态，分离时直接使用提交。 */
export async function readTransferBaseline(directory: string, defaultBranch: string | null, selected?: string) {
  const { branch, commit, files } = await check(directory);
  const changes = files.map((f) => f.path);
  if (selected !== undefined) return { ref: selected, commit: await resolveCommit(directory, selected), changes };
  if (defaultBranch !== null)
    return { ref: defaultBranch, commit: await resolveCommit(directory, `refs/heads/${defaultBranch}`), changes };
  if (commit === null) throw new AppError(ErrorCode.GitBaseBranchNotFound, 'Workspace has no commit', { branch });
  return { ref: branch ?? commit, commit, changes };
}

export function createDevelopment(
  deps: {
    db: DbExecutor;
    workspaceOccupied(id: string | undefined, directory: string): boolean;
    clock: Pick<Clock, 'now'>;
    locks: RepoLocks;
    projects: Pick<ProjectsService, 'getRecord' | 'getRepository' | 'canInspect' | 'list'>;
    settings: Pick<SettingsService, 'get'>;
    dataDir: string;
  },
  busy: (id: string) => boolean,
  publish: (id: string) => void,
  terminalOwners: (id: string) => string[],
  publishOwners: (owners: Conversation[]) => void,
) {
  const { db, clock, locks, projects, settings, dataDir } = deps;
  const repo = createDevelopmentRepo(db);
  const writes = createWorkspaceWrites(publish);
  const agents = createDevelopmentAgents(repo, db, projects.getRecord, busy, publishOwners);
  const pending = new Set<string>();
  const releasing = new Set<string>();
  const trusted = (projectId: string) => repo.trusted(projectId, projects.getRepository(projectId).repoPath);
  function describe(row: WorkspaceRecord, repoPath: string | undefined, isTrusted: boolean): AssistantWorkspaceDTO {
    const { id, projectId, kind, directory, branch, baseSha, originalPaths } = row;
    const problem =
      row.problem ??
      (repoPath !== row.repoPath
        ? 'project'
        : !row.identity
          ? 'interrupted'
          : identity(directory) !== row.identity
            ? 'missing'
            : undefined);
    const status =
      row.releasedAt !== null
        ? Status.Released
        : pending.has(id)
          ? Status.Creating
          : problem
            ? Status.Failed
            : Status.Ready;
    return {
      id,
      projectId,
      kind,
      directory,
      branch,
      baseSha,
      originalPaths,
      status,
      ...(status === Status.Failed && { problem }),
      trusted: isTrusted,
      configSources: status === Status.Ready ? projectConfigSources(directory) : [],
    };
  }
  function get(id: string) {
    const row = repo.get(id);
    if (!row) throw unavailable(id);
    return row;
  }
  function info(id: string) {
    const row = get(id);
    const path = projects.list().find((p) => p.id === row.projectId)?.repoPath;
    return describe(row, path, repo.trusted(row.projectId, row.repoPath));
  }
  function workspaceMeta(id: string) {
    const row = repo.get(id);
    if (!row) return undefined;
    return {
      id: row.id,
      kind: row.kind,
      released: row.releasedAt !== null,
      baseSha: row.baseSha,
      directory: row.directory,
      projectId: row.projectId,
      repoPath: row.repoPath,
    };
  }
  function catalog(conversations: Conversation[]) {
    const referenced = new Set(conversations.map((c) => c.workspaceId));
    const paths = new Map(projects.list().map((p) => [p.id, p.repoPath]));
    const trusts = new Map(repo.trusts().map((t) => [t.projectId, t.repoPath]));
    return {
      delegations: new Map(
        db
          .select({
            childId: jobs.childId,
            parentId: jobs.parentId,
            finishedAt: jobs.finishedAt,
            targetProjectId: jobs.targetProjectId,
          })
          .from(jobs)
          .all()
          .map((j) => [j.childId, j]),
      ),
      workspaces: new Map(
        repo
          .all()
          .filter((row) => referenced.has(row.id))
          .map((row) => [row.id, describe(row, paths.get(row.projectId), trusts.get(row.projectId) === row.repoPath)]),
      ),
      agents: new Map(agents.all().map((a) => [a.id, a])),
    };
  }
  function active(id: string, projectId: string | null) {
    const workspace = info(id);
    if (workspace.projectId !== projectId || workspace.status !== Status.Ready) throw unavailable(id);
    const repository = projects.getRepository(workspace.projectId).repoPath;
    if (
      workspace.kind === Kind.Direct
        ? repository !== workspace.directory
        : !matchesLinkedCheckout(repository, workspace.directory)
    )
      throw unavailable(workspace.id);
    if (releasing.has(id)) throw occupied(id);
    return workspace;
  }
  function of(c: Conversation, workspaceId?: string) {
    if (!c.workspaceId || (workspaceId !== undefined && workspaceId !== c.workspaceId)) throw unavailable(c.id);
    return active(c.workspaceId, c.projectId);
  }
  function verifiedDirectory(workspace: AssistantWorkspaceDTO) {
    if (!workspace.trusted && workspace.configSources.length)
      throw new AppError(ErrorCode.AssistantWorkspaceUnavailable, 'Project configuration requires explicit trust', {
        id: workspace.id,
        configSources: workspace.configSources,
      });
    return workspace.directory;
  }
  function runtime(c: Conversation) {
    return verifiedDirectory(of(c));
  }

  function workspaceDirectory(projectId: string, workspaceId: string) {
    return verifiedDirectory(active(workspaceId, projectId));
  }

  const resolveCheckout: ResolveCheckout = async (projectId, workspaceId) => {
    const workspace = workspaceId === undefined ? undefined : active(workspaceId, projectId);
    const repository = projects.getRepository(projectId).repoPath;
    const directory = workspace ? verifiedDirectory(workspace) : repository;
    const stamp = identity(directory);
    if (!stamp) throw unavailable(workspaceId ?? projectId);
    const [listed, status] = await Promise.all([
      listWorktrees(directory),
      readStatus(directory, { readOnly: true, includeUntracked: false }),
    ]);
    const belongs = (path: string) => listed.find((tree) => !tree.prunable && relative(path, tree.path) === '');
    const tree = belongs(directory);
    if (
      !tree ||
      !belongs(repository) ||
      tree.branch !== status.branch ||
      projects.getRecord(projectId).repoPath !== repository ||
      identity(directory) !== stamp ||
      (workspace && workspaceDirectory(projectId, workspace.id) !== directory)
    )
      throw unavailable(workspaceId ?? projectId);
    return {
      directory,
      isolated: workspace?.kind === Kind.Isolated,
      ...(workspace?.kind === Kind.Isolated && { managedBranch: workspace.branch }),
      identity: stamp,
      branch: status.branch,
      head: status.commit,
    };
  };

  // 活动委派在出队后仍可能等模型、等授权或继续派发。再次定位时不能把另一分支当作原授权。
  async function resolveForConversation(origin: Pick<Conversation, 'id'>, projectId: string, workspaceId?: string) {
    const current = await resolveCheckout(projectId, workspaceId);
    if (workspaceId) {
      const job = jobFor(db, origin.id);
      if (job) assertDelegatedCheckout(job, active(workspaceId, projectId), current);
    }
    return current;
  }

  async function createWorkspace(
    input: Pick<OpenDevelopmentConversation, 'projectId' | 'kind' | 'ref' | 'branch'> | DevelopmentProposal,
    beforeCreate?: () => Promise<void>,
  ) {
    const { projectId, kind, ref, branch: requested } = input;
    const expected = 'currentBranch' in input ? input : undefined;
    const { repoPath, slug } = projects.getRepository(projectId);
    return locks.run(repoPath, async () => {
      const status = await check(repoPath);
      if (
        expected &&
        (expected.directory !== repoPath ||
          (!trusted(projectId) && projectConfigSources(repoPath).length > 0) ||
          expected.currentBranch !== status.branch ||
          expected.commit !== status.commit ||
          (!expected.dirty && status.files.length && kind === Kind.Direct))
      )
        throw new AppError(
          ErrorCode.AssistantWorkspaceUnavailable,
          'The project changed since the proposal. Ask for a new plan.',
          { projectId },
        );
      const isolated = kind === Kind.Isolated;
      const id = randomUUID();
      const baseSha = isolated ? await resolveCommit(repoPath, ref ?? 'HEAD') : (status.commit ?? '');
      if (requested) {
        if (
          requested.startsWith(BRANCH_PREFIX) ||
          requested.includes('@{') ||
          !(await isValidBranchName(repoPath, requested))
        )
          throw new AppError(ErrorCode.ValidationFailed, 'Invalid branch name');
        if (await branchExists(repoPath, requested))
          throw new AppError(ErrorCode.GitBranchExists, 'Branch already exists', { branch: requested });
      }
      const branch = requested ?? (isolated ? `aw/dev-${id.slice(0, 12)}` : status.branch);
      let directory = repoPath;
      if (isolated) {
        const parent = join(settings.get('worktree.rootDir') ?? join(dataDir, 'worktrees'), slug);
        await mkdir(parent, { recursive: true });
        directory = join(await realpath(parent), `dev-${id}`);
      }
      // 等待仓库锁或准备目录期间，上级工作区与授权都可能变化。
      if (beforeCreate) await beforeCreate();
      repo.insert({
        id,
        kind,
        projectId,
        directory,
        repoPath,
        branch,
        baseSha,
        createdAt: clock.now(),
        identity: null,
        releasedAt: null,
        problem: null,
        originalPaths: isolated ? [] : status.files.map((file) => file.path),
      });
      pending.add(id);
      try {
        if (branch !== null && isolated)
          await runGit(['worktree', 'add', '-b', branch, directory, baseSha], { cwd: repoPath });
        else if (requested) {
          writes.claim(id, directory);
          try {
            await runGit(['switch', '-c', requested], { cwd: directory });
          } finally {
            writes.release(id);
          }
        }
        const stamp = identity(directory);
        if (!stamp) throw unavailable(id);
        repo.record(id, { identity: stamp });
      } catch (error) {
        repo.record(id, { problem: 'creation' });
        throw error;
      } finally {
        pending.delete(id);
      }
      return active(id, projectId);
    });
  }
  const associated = (id: string) => repo.associated(id).map((c) => ({ ...c, busy: busy(c.id) }));
  async function list(projectId: string) {
    const { repoPath: directory } = projects.getRepository(projectId);
    const current = await check(directory);
    const isTrusted = trusted(projectId);
    const rows = repo.all(projectId).filter((row) => row.releasedAt === null && row.kind === Kind.Isolated);
    const trees = rows.length ? await listWorktrees(directory) : [];
    const owners = Map.groupBy(repo.ownersByProject(projectId), (owner) => owner.workspaceId);
    const items = await Promise.all(
      rows.map(async (row) => {
        const tree = trees.find((t) => !t.prunable && relative(t.path, row.directory) === '');
        // 只有 Git 与创建意向的路径、分支和基准都吻合时，才能接回中断的受管目录。
        if (!row.identity && !pending.has(row.id) && tree?.branch === row.branch && tree.commit === row.baseSha) {
          row.identity = identity(row.directory);
          if (row.identity) {
            row.problem = null;
            repo.record(row.id, { identity: row.identity, problem: null });
          }
        }
        const workspace = describe(row, directory, isTrusted);
        const conversations = (owners.get(row.id) ?? []).map(({ id, title }) => ({ id, title, busy: busy(id) }));
        const terminals = terminalOwners(row.id);
        const state = {
          ...workspace,
          locked: Boolean(tree?.locked),
          terminals: terminals.length,
          terminalOwners: terminals,
          conversations,
        };
        if (workspace.status !== Status.Ready) return { ...state, ignored: [], outputs: [], changes: [], commits: 0 };
        const status = await check(row.directory);
        const { preview } = await workspaceOutputs(row.directory);
        const commits = await runGit(['rev-list', '--count', `${row.baseSha}..HEAD`], { cwd: row.directory });
        return {
          ...state,
          ...preview,
          branch: status.branch,
          changes: status.files.map((f) => f.path),
          commits: Number(commits.stdout.trim()),
        };
      }),
    );
    return {
      projectId,
      directory,
      branch: current.branch,
      commit: current.commit,
      changes: current.files.map((f) => f.path),
      configSources: projectConfigSources(directory),
      trusted: isTrusted,
      items,
    };
  }
  function occupiedDirectory(row: WorkspaceRecord) {
    return (
      !!writes.holder(row.directory) ||
      terminalOwners(row.id).length > 0 ||
      deps.workspaceOccupied(row.id, row.directory)
    );
  }

  function acquireWrite(directory: string, ownerId?: string) {
    if (
      deps.workspaceOccupied(undefined, directory) ||
      repo
        .all()
        .some(
          (row) =>
            row.releasedAt === null &&
            row.directory === directory &&
            (terminalOwners(row.id).length || deps.workspaceOccupied(row.id, directory)),
        )
    )
      throw occupied(directory);
    if (ownerId && writes.holder(directory) === ownerId) return writes.pin(ownerId, directory);
    const lease = randomUUID();
    writes.claim(lease, directory);
    const unpin = writes.pin(lease, directory);
    return () => {
      unpin();
      writes.release(lease);
    };
  }

  /** 仅返回仍受管且可使用的候选。分支与占用从实际状态查询，不接受调用者传入路径。 */
  async function choices(projectId: string, listed?: Awaited<ReturnType<typeof listWorktrees>>) {
    const repoPath = projects.getRepository(projectId).repoPath;
    const rows = repo.all(projectId);
    if (!rows.length) return [];
    const current = listed ?? (await listWorktrees(repoPath));
    const isTrusted = trusted(projectId);
    return rows.flatMap((row) => {
      const item = describe(row, repoPath, isTrusted);
      if (item.status !== Status.Ready || releasing.has(item.id) || (!item.trusted && item.configSources.length))
        return [];
      const actual = current.find((tree) => !tree.prunable && tree.path === item.directory);
      if (!actual) return [];
      return [
        {
          workspaceId: item.id,
          directory: item.directory,
          kind: item.kind,
          branch: actual.branch,
          busy: occupiedDirectory(row) || associated(row.id).some((c) => c.busy),
        },
      ];
    });
  }

  function assertRemoving(row: WorkspaceRecord) {
    if (
      !row.branch ||
      identity(row.directory) !== row.identity ||
      !matchesLinkedCheckout(row.repoPath, row.directory, { branch: row.branch })
    )
      throw unavailable(row.id);
  }

  async function release(id: string, outputsRevision?: string) {
    const row = get(id);
    if (hasActiveDelegation(db, id)) throw occupied(id);
    if (row.kind !== Kind.Isolated) throw unavailable(id);
    await locks.run(row.repoPath, async () => {
      active(id, row.projectId);
      if (occupiedDirectory(row) || associated(id).some((c) => c.busy)) throw occupied(id);
      releasing.add(id);
      try {
        const tree = (await listWorktrees(row.repoPath)).find((t) => relative(t.path, row.directory) === '');
        if (!tree || tree.prunable || tree.locked || !tree.branch || tree.branch !== row.branch) throw unavailable(id);
        const status = await check(row.directory);
        if (status.branch !== row.branch) throw unavailable(id);
        if (!status.clean) throw occupied(id);
        const { preview: outputs, junctions } = await workspaceOutputs(row.directory);
        if (
          hasActiveDelegation(db, id) ||
          outputs.ignored.length ||
          outputs.outputsRevision !== outputsRevision ||
          occupiedDirectory(row) ||
          associated(id).some((c) => c.busy)
        )
          throw occupied(id);
        assertRemoving(row);
        // 在最终检查后单独解除 Windows 依赖目录联接。只删除链接本身，不递归清理链接目标。
        for (const [file, target] of junctions) {
          if (!lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() || readlinkSync(file) !== target)
            throw occupied(id);
          unlinkSync(file);
        }
        await runGit(['worktree', 'remove', row.directory], { cwd: row.repoPath });
        if (existsSync(row.directory)) throw unavailable(id);
        repo.record(id, { releasedAt: clock.now() });
        for (const c of associated(id)) publish(c.id);
      } finally {
        releasing.delete(id);
      }
    });
  }
  async function discard(id: string, allowedConversationId?: string, beforeRemove?: () => Promise<void>) {
    const row = get(id);
    if (row.kind !== Kind.Isolated) throw unavailable(id);
    const blocked = () =>
      hasActiveDelegation(db, id) ||
      occupiedDirectory(row) ||
      associated(id).some((c) => c.busy || (allowedConversationId !== undefined && c.id !== allowedConversationId));
    await locks.run(row.repoPath, async () => {
      active(id, row.projectId);
      if (blocked()) throw occupied(id);
      releasing.add(id);
      try {
        const tree = (await listWorktrees(row.repoPath)).find((t) => relative(t.path, row.directory) === '');
        if (
          !tree ||
          tree.prunable ||
          tree.locked ||
          !tree.branch ||
          tree.branch !== row.branch ||
          identity(row.directory) !== row.identity
        )
          throw unavailable(id);
        const { junctions, preview } = await workspaceOutputs(row.directory);
        if (beforeRemove) {
          // 合回只覆盖补丁中的文件。未纳入合回的本地资料留给用户单独处理。
          if (preview.ignored.length || preview.outputsRevision) throw occupied(id);
          await beforeRemove();
        }
        if (blocked()) throw occupied(id);
        assertRemoving(row);
        // 在最终检查后单独解除 Windows 依赖目录联接。只删除链接本身，不递归清理链接目标。
        for (const [file, target] of junctions) {
          if (!lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() || readlinkSync(file) !== target)
            throw occupied(id);
          unlinkSync(file);
        }
        await runGit(['worktree', 'remove', '--force', row.directory], { cwd: row.repoPath });
        if (existsSync(row.directory)) throw unavailable(id);
        repo.record(id, { releasedAt: clock.now() });
        for (const c of associated(id)) publish(c.id);
      } finally {
        releasing.delete(id);
      }
    });
  }
  async function activity(projectId: string | undefined) {
    const paths = new Map(projects.list().map((p) => [p.id, p.repoPath]));
    const statuses = new Map<string, ReturnType<typeof check>>();
    return Promise.all(
      repo.activeWorkspaces(projectId).map(async (row) => {
        const { id, directory, branch } = row;
        const owners = terminalOwners(id);
        const state = {
          id,
          directory,
          kind: row.kind,
          projectId: row.projectId,
          terminals: owners.length,
          terminalOwners: owners,
          ownerId: writes.holder(directory),
        };
        if (describe(row, paths.get(row.projectId), false).status !== Status.Ready)
          return { ...state, branch, changes: null };
        let pending = statuses.get(directory);
        if (!pending) {
          pending = check(directory);
          statuses.set(directory, pending);
        }
        const status = await pending;
        return { ...state, branch: status.branch, changes: status.files.length };
      }),
    );
  }
  return {
    writes,
    activity,
    of,
    runtime,
    info,
    workspaceMeta,
    resolveCheckout,
    resolveForConversation,
    workspaceDirectory,
    choices,
    acquireWrite,
    catalog,
    active,
    agents,
    list,
    release,
    discard,
    createWorkspace,
    trusted,
    hasDirectory: repo.hasDirectory,
    hasIsolatedDirectory: (directory: string) => repo.hasDirectory(directory, Kind.Isolated),
    forTerminal(c: Conversation) {
      const directory = runtime(c);
      if (writes.executing(directory)) throw occupied(directory);
      return directory;
    },
    modelProjects() {
      const grants = new Map(repo.trusts().map((x) => [x.projectId, x.repoPath]));
      return projects
        .list()
        .filter(
          (p) =>
            projects.canInspect(p) && (grants.get(p.id) === p.repoPath || !projectConfigSources(p.repoPath).length),
        );
    },
    trust(projectId: string, allow: boolean) {
      const project = allow ? projects.getRepository(projectId) : projects.getRecord(projectId);
      repo.trust(projectId, project.repoPath, allow);
      for (const c of repo.ownersByProject(projectId)) if (c.workspaceId) publish(c.id);
    },
  };
}
