import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createProjectOp, ErrorCode, getTaskOp, taskDiffOp } from '@aw/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { rewriteWorktreeLink } from '../../../test/helpers/git.ts';
import { addProject, createTask, taskReaches } from '../../../test/helpers/tasks.ts';
import { DATABASE_FILE } from '../../core/db/database.ts';
import { branchName } from './worktrees.service.ts';

let t: TestApp;
beforeEach(async () => {
  t = await createTestApp();
});
afterEach(() => t.close());

describe('worktrees', () => {
  it('分支名为 aw/<任务编号>-<标题转写>，标题无 ASCII 时只用编号', () => {
    expect(branchName('T-12', 'Add CSV export (v2)')).toBe('aw/T-12-add-csv-export-v2');
    expect(branchName('T-3', '退款单分页')).toBe('aw/T-3');
  });

  it('同一仓库并发为 5 个任务创建 worktree，全部就绪且互不干扰', async () => {
    const { repo, project } = await addProject(t);
    const tasks = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        createTask(t, { projectId: project.id, workflow: 'bugfix', requirement: `Task ${i}`, start: false }),
      ),
    );
    const { worktrees } = t.app.services;
    const created = await Promise.all(
      tasks.map((task) =>
        worktrees.create({
          taskId: task.id,
          taskKey: task.key,
          title: task.title,
          projectId: project.id,
          projectSlug: project.slug,
          repoPath: repo.path,
          baseBranch: 'main',
        }),
      ),
    );

    const head = (await repo.git('rev-parse', 'main')).trim();
    expect(created.map((w) => [w.status, w.baseCommit, existsSync(w.path)])).toEqual(
      tasks.map(() => ['ready', head, true]),
    );
    const listed = await repo.git('worktree', 'list', '--porcelain');
    for (const w of created) expect(listed).toContain(`branch refs/heads/${w.branch}`);
    expect(new Set(created.map((w) => w.path)).size).toBe(5);
  });

  it('项目本身是链接工作树时，只切换项目目录的分支不影响已登记的独立任务', async () => {
    const { repo } = await addProject(t);
    const directory = join(t.dataDir, 'linked project');
    await repo.git('worktree', 'add', '-b', 'linked', directory);
    const { body: project, status } = await t.call(createProjectOp, { repoPath: directory });
    expect(status).toBe(201);
    const ready = taskReaches(t, 'plan_review');
    const task = await createTask(t, {
      projectId: project.id,
      workflow: 'bugfix',
      checkpoints: { confirm_plan: true },
    });
    await ready;
    const { worktrees } = t.app.services;
    const tree = worktrees.readyByTask(task.id);
    if (!tree) throw new Error('Missing task checkout');
    await repo.git('-C', directory, 'switch', '-c', 'later');
    expect((await t.call(taskDiffOp, { id: task.id })).status).toBe(200);
    await worktrees.verifyDelivery(tree);
    expect(await repo.git('-C', tree.path, 'branch', '--show-current')).toBe(tree.branch);
  });

  it('删除 worktree 与分支；保留分支时只删 worktree', async () => {
    const { repo, project } = await addProject(t);
    const [kept, dropped] = await Promise.all(
      ['Keep me', 'Drop me'].map((requirement) =>
        createTask(t, { projectId: project.id, workflow: 'bugfix', requirement, start: false }),
      ),
    );
    if (kept === undefined || dropped === undefined) throw new Error('tasks not created');
    const make = (task: typeof kept) =>
      t.app.services.worktrees.create({
        taskId: task.id,
        taskKey: task.key,
        title: task.title,
        projectId: project.id,
        projectSlug: project.slug,
        repoPath: repo.path,
        baseBranch: 'main',
      });
    const [a, b] = await Promise.all([make(kept), make(dropped)]);

    await t.app.services.worktrees.remove(a, { repoPath: repo.path, deleteBranch: false });
    await t.app.services.worktrees.remove(b, { repoPath: repo.path, deleteBranch: true });

    expect(t.app.services.worktrees.findByTask(kept.id)).toMatchObject({ status: 'removed' });
    expect([existsSync(a.path), existsSync(b.path)]).toEqual([false, false]);
    expect(await repo.git('branch', '--list', 'aw/*', '--format=%(refname:short)')).toBe(a.branch);
  });

  it('分支已存在时创建失败：worktree 记为 error，返回 WORKTREE_CREATE_FAILED', async () => {
    const { repo, project } = await addProject(t);
    const task = await createTask(t, { projectId: project.id, workflow: 'bugfix', requirement: 'Clash', start: false });
    await repo.git('branch', branchName(task.key, task.title));

    await expect(
      t.app.services.worktrees.create({
        taskId: task.id,
        taskKey: task.key,
        title: task.title,
        projectId: project.id,
        projectSlug: project.slug,
        repoPath: repo.path,
        baseBranch: 'main',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.WorktreeCreateFailed });
    const failed = t.app.services.worktrees.findByTask(task.id);
    if (failed === undefined) throw new Error('Missing failed worktree');
    expect(failed.status).toBe('error');
    const original = await repo.git('rev-parse', failed.branch);
    await t.app.services.worktrees.recoverPreparation(failed, repo.path);
    expect(await repo.git('show-ref', '--verify', '--hash', `refs/heads/${failed.branch}`)).toBe(original);
  });
});

it('升级仅补记 Git 双向登记且归属唯一的在途检出，不冒认相同路径的新目录', async () => {
  const { repo, project } = await addProject(t);
  const old = await addProject(t);
  const foreign = await addProject(t);
  const create = async (name: string, snapshot?: { repoPath: string; commit: string }) => {
    const task = await createTask(t, { projectId: project.id, workflow: 'bugfix', requirement: name, start: false });
    return t.app.services.worktrees.create({
      taskId: task.id,
      taskKey: task.key,
      title: task.title,
      projectId: project.id,
      projectSlug: project.slug,
      repoPath: repo.path,
      baseBranch: 'main',
      ...(snapshot && { snapshot }),
    });
  };
  const detached = await create('wrong branch');
  const conflict = await create('another owner');
  const replacement = await create('known identity');
  const valid = await create('legacy task', {
    repoPath: old.repo.path,
    commit: await old.repo.git('rev-parse', 'HEAD'),
  });
  await t.close();
  {
    using db = new DatabaseSync(join(t.dataDir, DATABASE_FILE));
    db.prepare('UPDATE worktrees SET identity=NULL, old_identity=NULL WHERE id<>?').run(replacement.id);
    db.prepare('UPDATE projects SET repo_path=? WHERE id=?').run(conflict.path, foreign.project.id);
  }
  await repo.git('-C', detached.path, 'checkout', '--detach');
  const moved = `${replacement.path}.previous`;
  await rename(replacement.path, moved);
  await mkdir(replacement.path);
  await writeFile(join(replacement.path, '.git'), await readFile(join(moved, '.git')));
  t = await createTestApp({ dataDir: t.dataDir });
  const { worktrees } = t.app.services;
  expect(worktrees.findByTask(valid.taskId)).toMatchObject({
    identity: valid.identity,
    oldIdentity: valid.oldIdentity,
  });
  expect((await t.call(taskDiffOp, { id: valid.taskId })).status).toBe(200);
  expect(worktrees.findByTask(replacement.taskId)?.identity).toBe(replacement.identity);
  for (const w of [detached, conflict]) expect(worktrees.findByTask(w.taskId)?.identity).toBeNull();
  for (const w of [detached, conflict, replacement]) {
    expect((await t.call(getTaskOp, { id: w.taskId })).body.id).toBe(w.taskId);
    expect((await t.call(taskDiffOp, { id: w.taskId })).raw.json()).toMatchObject({
      error: { code: ErrorCode.AssistantWorkspaceUnavailable },
    });
  }
});

it('原地改写 .git 指向另一仓库同名分支，不读差异也不删除两边工作树', async () => {
  const { repo, project } = await addProject(t);
  const foreign = await addProject(t);
  const task = await createTask(t, { projectId: project.id, workflow: 'bugfix', start: false });
  const { worktrees } = t.app.services;
  const tree = await worktrees.create({
    taskId: task.id,
    taskKey: task.key,
    title: task.title,
    projectId: project.id,
    projectSlug: project.slug,
    repoPath: repo.path,
    baseBranch: 'main',
  });
  const other = join(t.dataDir, 'foreign');
  await foreign.repo.git('worktree', 'add', '-b', tree.branch, other);
  await rewriteWorktreeLink(tree.path, await readFile(join(other, '.git'), 'utf8'));
  await writeFile(join(tree.path, 'owner.txt'), 'keep');
  expect((await t.call(taskDiffOp, { id: task.id })).raw.json()).toMatchObject({
    error: { code: ErrorCode.AssistantWorkspaceUnavailable },
  });
  await expect(worktrees.remove(tree, { repoPath: repo.path, deleteBranch: true })).rejects.toMatchObject({
    code: ErrorCode.AssistantWorkspaceUnavailable,
  });
  expect(await readFile(join(tree.path, 'owner.txt'), 'utf8')).toBe('keep');
  expect(await repo.git('rev-parse', tree.branch)).toBe(tree.baseCommit);
  expect(await foreign.repo.git('-C', other, 'branch', '--show-current')).toBe(tree.branch);
});

it('等待预览退出期间替换同路径目录，清理必须保留新目录、原分支与错误现场', async () => {
  const { repo, project } = await addProject(t);
  const task = await createTask(t, {
    projectId: project.id,
    workflow: 'bugfix',
    requirement: 'keep user files',
    start: false,
  });
  const { worktrees } = t.app.services;
  const tree = await worktrees.create({
    taskId: task.id,
    taskKey: task.key,
    title: task.title,
    projectId: project.id,
    projectSlug: project.slug,
    repoPath: repo.path,
    baseBranch: 'main',
  });
  const marker = join(tree.path, 'owner.txt');
  const unsubscribe = worktrees.onBeforeRemove(async () => {
    await rename(tree.path, `${tree.path}.old`);
    await mkdir(tree.path);
    await writeFile(marker, 'later registration');
  });
  try {
    await expect(worktrees.remove(tree, { repoPath: repo.path, deleteBranch: true })).rejects.toMatchObject({
      code: ErrorCode.AssistantWorkspaceUnavailable,
    });
    expect(await readFile(marker, 'utf8')).toBe('later registration');
    expect(await repo.git('rev-parse', tree.branch)).toBe(tree.baseCommit);
    expect(worktrees.findByTask(task.id)?.status).toBe('error');
  } finally {
    unsubscribe();
  }
});
