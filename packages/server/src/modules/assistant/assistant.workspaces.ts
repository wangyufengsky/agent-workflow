import { randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { mkdir, realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';
import {
  AppError,
  type AssistantWorkspaceDTO,
  ErrorCode,
  DevelopmentWorkspaceKind as Kind,
  type OpenDevelopmentConversation,
  DevelopmentWorkspaceStatus as Status,
} from '@aw/shared';
import type { Clock } from '../../core/clock.ts';
import type { DbExecutor } from '../../core/db/database.ts';
import { listWorktrees, type RepoLocks, readStatus, resolveCommit, runGit } from '../git/index.ts';
import type { ProjectsService } from '../projects/index.ts';
import type { SettingsService } from '../settings/index.ts';
import { createDevelopmentAgents } from './assistant.agents.ts';
import { createDevelopmentRepo, type WorkspaceRecord } from './assistant.development.repo.ts';
import { projectConfigSources } from './assistant.project-config.ts';
import type { Conversation } from './assistant.repo.ts';
import { createWorkspaceWrites } from './assistant.writes.ts';

function identity(dir: string) {
  const root = statSync(dir, { throwIfNoEntry: false, bigint: true });
  const git = statSync(join(dir, '.git'), { throwIfNoEntry: false, bigint: true });
  if (!root || !git || relative(dir, realpathSync(dir)) !== '') return null;
  return `${root.dev}:${root.ino}:${git.dev}:${git.ino}`;
}

const unavailable = (id: string) =>
  new AppError(ErrorCode.AssistantWorkspaceUnavailable, 'Workspace is no longer available', { id });
const occupied = (id: string) =>
  new AppError(ErrorCode.AssistantWorkspaceBusy, 'Workspace is active or has local changes', { id });
const check = async (cwd: string) => readStatus(cwd, { readOnly: true, includeUntracked: 'all' });

export function createDevelopment(
  deps: {
    db: DbExecutor;
    clock: Pick<Clock, 'now'>;
    locks: RepoLocks;
    projects: Pick<ProjectsService, 'getRecord' | 'list'>;
    settings: Pick<SettingsService, 'get'>;
    dataDir: string;
  },
  busy: (id: string) => boolean,
  publish: (id: string) => void,
  terminals: (id: string) => number,
) {
  const { db, clock, locks, projects, settings, dataDir } = deps;
  const repo = createDevelopmentRepo(db);
  const writes = createWorkspaceWrites(publish);
  const agents = createDevelopmentAgents(repo, db, projects.getRecord, busy, publish);
  const pending = new Set<string>();
  const releasing = new Set<string>();
  const trusted = (projectId: string) => repo.trusted(projectId, projects.getRecord(projectId).repoPath);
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
  function catalog(conversations: Conversation[]) {
    const referenced = new Set(conversations.map((c) => c.workspaceId));
    const paths = new Map(projects.list().map((p) => [p.id, p.repoPath]));
    const trusts = new Map(repo.trusts().map((t) => [t.projectId, t.repoPath]));
    return {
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
    if (releasing.has(id)) throw occupied(id);
    return workspace;
  }
  function of(c: Conversation, workspaceId?: string) {
    if (!c.workspaceId || (workspaceId !== undefined && workspaceId !== c.workspaceId)) throw unavailable(c.id);
    return active(c.workspaceId, c.projectId);
  }
  function runtime(c: Conversation) {
    const workspace = of(c);
    if (!workspace.trusted && workspace.configSources.length)
      throw new AppError(ErrorCode.AssistantWorkspaceUnavailable, 'Project configuration requires explicit trust', {
        id: workspace.id,
        configSources: workspace.configSources,
      });
    return workspace.directory;
  }
  async function createWorkspace({
    projectId,
    kind,
    ref,
  }: Pick<OpenDevelopmentConversation, 'projectId' | 'kind' | 'ref'>) {
    const { repoPath, slug } = projects.getRecord(projectId);
    return locks.run(repoPath, async () => {
      const status = await check(repoPath);
      const isolated = kind === Kind.Isolated;
      const id = randomUUID();
      const baseSha = isolated ? await resolveCommit(repoPath, ref ?? 'HEAD') : (status.commit ?? '');
      const branch = isolated ? `aw/dev-${id.slice(0, 12)}` : status.branch;
      let directory = repoPath;
      if (isolated) {
        const parent = join(settings.get('worktree.rootDir') ?? join(dataDir, 'worktrees'), slug);
        await mkdir(parent, { recursive: true });
        directory = join(await realpath(parent), `dev-${id}`);
      }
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
    const { repoPath: directory } = projects.getRecord(projectId);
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
        const state = { ...workspace, locked: Boolean(tree?.locked), terminals: terminals(row.id), conversations };
        if (workspace.status !== Status.Ready) return { ...state, ignored: [], changes: [], commits: 0 };
        const status = await check(row.directory);
        const ignored = await runGit(['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], {
          cwd: row.directory,
        });
        const commits = await runGit(['rev-list', '--count', `${row.baseSha}..HEAD`], { cwd: row.directory });
        return {
          ...state,
          ignored: ignored.stdout.split('\0').filter(Boolean),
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
  async function release(id: string) {
    const row = get(id);
    if (row.kind !== Kind.Isolated) throw unavailable(id);
    await locks.run(row.repoPath, async () => {
      active(id, row.projectId);
      if (terminals(id) || associated(id).some((c) => c.busy)) throw occupied(id);
      releasing.add(id);
      try {
        const tree = (await listWorktrees(row.repoPath)).find((t) => relative(t.path, row.directory) === '');
        if (!tree || tree.prunable || tree.locked || !tree.branch) throw unavailable(id);
        const { stdout } = await runGit(
          ['status', '--porcelain=v1', '--ignored=matching', '-z', '--untracked-files=all'],
          { cwd: row.directory },
        );
        if (stdout !== '' || terminals(id) || associated(id).some((c) => c.busy)) throw occupied(id);
        if (identity(row.directory) !== row.identity) throw unavailable(id);
        await runGit(['worktree', 'remove', row.directory], { cwd: row.repoPath });
        repo.record(id, { releasedAt: clock.now() });
        for (const c of associated(id)) publish(c.id);
      } finally {
        releasing.delete(id);
      }
    });
  }
  async function activity(projectId: string | undefined, terminalOwners: (id: string) => string[]) {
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
    catalog,
    active,
    agents,
    list,
    release,
    createWorkspace,
    trusted,
    hasDirectory: repo.hasDirectory,
    modelProjects() {
      const grants = new Map(repo.trusts().map((x) => [x.projectId, x.repoPath]));
      return projects.list().filter((p) => grants.get(p.id) === p.repoPath || !projectConfigSources(p.repoPath).length);
    },
    trust(projectId: string, allow: boolean) {
      repo.trust(projectId, projects.getRecord(projectId).repoPath, allow);
      for (const c of repo.ownersByProject(projectId)) if (c.workspaceId) publish(c.id);
    },
  };
}
