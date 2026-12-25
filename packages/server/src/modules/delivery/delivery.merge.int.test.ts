import { mkdir, mkdtemp, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DeliveryStrategy, ErrorCode, GitMergeStrategy } from '@aw/shared';
import { describe, expect, it } from 'vitest';
import { createTestRepo, type TestRepo } from '../../../test/helpers/git.ts';
import { createRepoLocks, listWorktrees } from '../git/index.ts';
import { checkDeliverable, mergeAsUser, mergeLocally } from './delivery.merge.ts';

async function prepareMerge(revalidate?: (repo: TestRepo) => Promise<void>) {
  const repo = await createTestRepo();
  const worktreePath = join(await realpath(await mkdtemp(join(tmpdir(), 'aw-task-'))), 'T-1');
  const branch = 'aw/T-1';
  await repo.git('worktree', 'add', '-q', '-b', branch, worktreePath);
  await writeFile(join(worktreePath, 'feature.txt'), 'feature\n');
  await repo.git('-C', worktreePath, 'add', 'feature.txt');
  await repo.git('-C', worktreePath, 'commit', '-q', '-m', 'feature');
  const source = await checkDeliverable({
    repoPath: repo.path,
    worktreePath,
    branch,
    targetBranch: 'main',
    checkTargetWorktree: true,
    ...(revalidate && { revalidate: () => revalidate(repo) }),
  });
  const merge = (repoPath = repo.path) =>
    mergeLocally(createRepoLocks(), {
      repoPath,
      source,
      targetBranch: 'main',
      strategy: DeliveryStrategy.Squash,
      message: 'T-1 feature',
      identity: null,
    });
  return { repo, merge, source };
}

describe('本地合并在仓库锁内复查目标分支所在的工作区（09 §7）', () => {
  it('从登记为项目的链接检出仍可交付到原主目录', async () => {
    const { repo, merge } = await prepareMerge();
    const project = join(await realpath(await mkdtemp(join(tmpdir(), 'aw-project-'))), 'linked');
    await repo.git('worktree', 'add', '-q', '-b', 'project', project);
    const before = await repo.git('rev-parse', 'HEAD');
    const outcome = await merge(project);
    expect(outcome).toMatchObject({ merged: true, commitSha: await repo.git('rev-parse', 'main') });
    expect(await readFile(join(repo.path, 'feature.txt'), 'utf8')).toBe('feature\n');
    expect(await repo.git('-C', project, 'rev-parse', 'HEAD')).toBe(before);
    expect(await repo.git('-C', project, 'status', '--porcelain')).toBe('');
  });

  it('任务预检后临时合并检出被替换，不能删除新目录中的本地文件', async () => {
    let file = '';
    const { repo, merge } = await prepareMerge(async (repo) => {
      const temp = (await listWorktrees(repo.path)).find((row) => row.branch === 'main');
      if (!temp || temp.path === repo.path) throw new Error('Missing temporary worktree');
      file = join(temp.path, 'keep.txt');
      await rename(temp.path, `${temp.path}-moved`);
      await mkdir(temp.path);
      await writeFile(file, 'keep');
    });
    await repo.git('switch', '-c', 'mine');
    const before = await repo.git('rev-parse', 'main');
    await expect.soft(merge()).rejects.toMatchObject({ code: ErrorCode.AssistantWorkspaceUnavailable });
    expect(await repo.git('rev-parse', 'main')).toBe(before);
    expect(await readFile(file, 'utf8')).toBe('keep');
  });

  it('工作台合并在复核期间切换分支时拒绝写入新分支', async () => {
    const { repo, source } = await prepareMerge();
    await repo.git('config', 'user.name', 'aw-test');
    await repo.git('config', 'user.email', 'aw-test@example.com');
    const before = await repo.git('rev-parse', 'main');
    await expect
      .soft(
        mergeAsUser(
          createRepoLocks(),
          {
            repoPath: repo.path,
            source: source.commit,
            target: 'main',
            strategy: GitMergeStrategy.Squash,
            message: 'feature',
          },
          async () => {
            await repo.git('switch', '-c', 'mine');
          },
        ),
      )
      .rejects.toMatchObject({ code: ErrorCode.AssistantWorkspaceUnavailable });
    expect(await repo.git('rev-parse', 'main')).toBe(before);
    expect(await repo.git('rev-parse', 'mine')).toBe(before);
    expect(await repo.git('status', '--porcelain')).toBe('');
  });

  it.each(['branch', 'index'] as const)('锁内检查任务来源期间目标检出变化，不能写入用户的新现场 %s', async (change) => {
    const { repo, merge } = await prepareMerge(async (repo) => {
      if (change === 'branch') await repo.git('switch', '-c', 'unrelated');
      else {
        await writeFile(join(repo.path, 'owner.txt'), 'keep');
        await repo.git('add', 'owner.txt');
      }
    });
    const main = await repo.git('rev-parse', 'HEAD');
    await expect(merge()).rejects.toMatchObject({
      code: change === 'branch' ? ErrorCode.AssistantWorkspaceUnavailable : ErrorCode.DeliveryTargetDirty,
    });
    expect(await repo.git('rev-parse', 'main')).toBe(main);
    expect(await repo.git('rev-parse', 'HEAD')).toBe(main);
    expect(await repo.git('status', '--porcelain')).toBe(change === 'branch' ? '' : 'A  owner.txt');
  });

  it('检查通过之后才暂存的文件：拒绝合并，不把它提交进交付，用户的暂存区原样保留', async () => {
    const { repo, merge } = await prepareMerge();

    // Between the check and the merge, the user stages unrelated work where main is checked out.
    await writeFile(join(repo.path, 'user-work.txt'), 'mine\n');
    await repo.git('add', 'user-work.txt');
    await expect(merge()).rejects.toMatchObject({
      code: ErrorCode.DeliveryTargetDirty,
      details: { branch: 'main', files: ['user-work.txt'] },
    });
    expect(await repo.git('log', '-1', '--format=%s', 'main')).toBe('init');
    expect(await repo.git('diff', '--cached', '--name-only')).toBe('user-work.txt');
  });
});
