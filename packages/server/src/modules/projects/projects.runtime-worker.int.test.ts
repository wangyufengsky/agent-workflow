import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectRuntimeCheckSchema } from '@aw/shared';
import { execa } from 'execa';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { systemClock } from '../../core/clock.ts';
import { createRepoLocks } from '../git/index.ts';
import { RuntimeCleanupError, type RuntimeWorkerInput, runProjectRuntimeCheck } from './projects.runtime-worker.ts';

let root: string;
let repo: string;
const git = (...args: string[]) => execa('git', args, { cwd: repo });
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'aw-runtime-test-'));
  repo = join(root, 'repo');
  await mkdir(join(root, 'workspace'));
  await execa('git', ['init', '-b', 'main', repo]);
  await writeFile(join(repo, 'file.txt'), 'original');
  await git('add', '.');
  await git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'initial');
});
afterEach(async () => rm(root, { recursive: true, force: true }));

function input(): RuntimeWorkerInput {
  return {
    repoPath: repo,
    workspaceRoot: join(root, 'workspace'),
    branch: 'main',
    checkCommand: null,
    preview: null,
    signal: new AbortController().signal,
    env: process.env,
    clock: systemClock,
    locks: createRepoLocks(),
    runCommand: async () => ({ passed: true, output: '', unrunnable: null, timedOut: false }),
  };
}

it('uses a detached worktree and removes it without changing the main checkout', async () => {
  const options = input();
  const expected = join(await realpath(options.workspaceRoot), 'worktree');
  let executed: string | undefined;
  options.checkCommand = 'configured command';
  options.runCommand = async (directory) => {
    executed = directory;
    await writeFile(join(directory, 'file.txt'), 'changed');
    return { passed: true, output: '', unrunnable: null, timedOut: false };
  };
  const result = await runProjectRuntimeCheck(options);
  expect(executed).toBe(expected);
  expect(result.repository.status).toBe('passed');
  expect(result.command.status).toBe('passed');
  expect(await readFile(join(repo, 'file.txt'), 'utf8')).toBe('original');
  expect((await git('worktree', 'list', '--porcelain')).stdout.match(/^worktree /gm)).toHaveLength(1);
});

it.each(['替换目录', '切换游离提交', '切换到同提交的分支'])(
  '环境检查命令后%s，不启动预览也不删除新内容',
  async (change) => {
    const options = input();
    let launched = false;
    const path = join(options.workspaceRoot, 'worktree');
    await writeFile(join(repo, 'file.txt'), 'reviewed');
    await git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-am', 'reviewed');
    options.checkCommand = 'temporary check';
    options.runCommand = async (directory) => {
      if (change === '替换目录') {
        const moved = join(root, 'previous');
        await rename(directory, moved);
        await mkdir(directory);
        await writeFile(join(directory, '.git'), await readFile(join(moved, '.git')));
      } else if (change === '切换游离提交') {
        await git('-C', directory, 'switch', '--detach', 'HEAD~1');
      } else {
        await git('-C', directory, 'switch', '-c', 'other');
      }
      await writeFile(join(directory, 'user.txt'), 'new directory');
      return { passed: true, output: '', unrunnable: null, timedOut: false };
    };
    options.preview = {
      command: `node -e "require('node:fs').writeFileSync('launched', 'yes');process.exit(1)"`,
      setupCommand: null,
      readyPath: '/',
      pages: ['/'],
      extraOrigins: [],
    };
    options.onProgress = () => {
      launched ||= existsSync(join(path, 'launched'));
    };
    await expect.soft(runProjectRuntimeCheck(options)).rejects.toBeInstanceOf(RuntimeCleanupError);
    expect.soft(launched).toBe(false);
    expect.soft(existsSync(join(path, 'user.txt'))).toBe(true);
    expect(await readFile(join(repo, 'file.txt'), 'utf8')).toBe('reviewed');
    expect(existsSync(join(options.workspaceRoot, 'journal.json'))).toBe(true);
  },
);

it('reports an invalid branch without running commands or leaving a worktree', async () => {
  const options = input();
  options.branch = 'missing';
  options.checkCommand = 'configured command';
  options.runCommand = () => {
    throw new Error('must not run');
  };
  const result = await runProjectRuntimeCheck(options);
  expect(result.repository.status).toBe('failed');
  expect(result.command.status).toBe('skipped');
  expect((await git('worktree', 'list', '--porcelain')).stdout.match(/^worktree /gm)).toHaveLength(1);
});

it('exposes a typed timeout separately from a nonzero exit', async () => {
  const options = input();
  options.checkCommand = 'configured command';
  options.runCommand = async () => ({ passed: false, output: 'late', unrunnable: null, timedOut: true });
  const result = await runProjectRuntimeCheck(options);
  expect(result.command).toMatchObject({ status: 'failed', reason: 'timeout', output: 'late' });
});

it('accepts results saved before failure reasons and infrastructure diagnostics existed', () => {
  const part = { status: 'failed', output: 'old output' };
  const result = projectRuntimeCheckSchema.parse({
    projectId: 'old',
    branch: 'main',
    configVersion: 1,
    checkCommand: null,
    preview: null,
    startedAt: 1,
    finishedAt: 2,
    status: 'completed',
    repository: part,
    command: part,
    previewResult: part,
  });
  expect(result.command.reason).toBeUndefined();
  expect(result.infrastructureError).toBeUndefined();
});
