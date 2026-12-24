import { existsSync, renameSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { ErrorCode, type ProjectJavaModule, type ProjectModuleConfiguration, type ProjectModuleRun } from '@aw/shared';
import pino from 'pino';
import { expect, it, vi } from 'vitest';
import { createFakeClock } from '../../../test/helpers/clock.ts';
import { writeFakeExecutable } from '../../../test/helpers/executables.ts';
import { createTestRepo } from '../../../test/helpers/git.ts';
import { systemClock } from '../../core/clock.ts';
import { host } from '../../core/platform.ts';
import { checkoutIdentity, createRepoLocks, listWorktrees } from '../git/index.ts';
import { createModuleRuntime } from './runtime.ts';
import { createRuntimeWorktree } from './runtime-worktree.ts';

const log = pino({ level: 'silent' });
const configuration: ProjectModuleConfiguration = {
  id: 'configuration',
  name: 'Probe',
  source: 'sandbox/Probe.java',
  scope: 'project',
  mainClass: 'Probe',
  directory: 'sandbox',
  review: [],
  fingerprint: 'probe-fingerprint',
  launch: {
    directory: 'sandbox',
    source: 'sandbox/Probe.java',
    mainClass: 'Probe',
    script: 'java-main',
    readyPath: '/health',
  },
};
const module: ProjectJavaModule = {
  id: 'module',
  name: 'Sandbox',
  directory: 'sandbox',
  kind: 'service',
  build: 'standalone',
  configurations: [configuration],
  checks: [],
  evidence: ['sandbox/Probe.java'],
};

function toolEnv(bin: string, javaHome?: string): NodeJS.ProcessEnv {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !['PATH', 'JAVA_HOME'].includes(key.toUpperCase())),
  );
  return { ...inherited, PATH: [bin, ...host.pathDirs(process.env)].join(delimiter), JAVA_HOME: javaHome };
}

async function fixture(baseline: string, env = process.env, clock = systemClock) {
  const dataDir = await mkdtemp(join(tmpdir(), 'module-runtime-'));
  const updates: ProjectModuleRun[] = [];
  const locks = createRepoLocks();
  const runtime = createModuleRuntime({ dataDir, clock, env, locks, log, onUpdate: (run) => updates.push(run) });
  const run: ProjectModuleRun = {
    id: 'trial',
    projectId: 'project',
    moduleId: module.id,
    configurationId: configuration.id,
    fingerprint: configuration.fingerprint,
    baseline,
    kind: 'launch',
    checkIds: [],
    status: 'starting',
    startedAt: 1,
    finishedAt: null,
    log: '',
    readyStatus: null,
    readyUrl: null,
  };
  return { dataDir, locks, runtime, run, updates };
}

it('runs the selected baseline in a detached checkout and stops the process before removing it', async () => {
  const javaHome = await mkdtemp(join(tmpdir(), 'module-java-'));
  const javaBin = join(javaHome, 'bin');
  await mkdir(javaBin);
  await writeFakeExecutable(javaBin, 'javac', '');
  await writeFakeExecutable(
    javaBin,
    'java',
    `
    if (process.argv.includes('-version')) {
      console.log('java.version = 21.0.1');
      console.log(${JSON.stringify(`java.home = ${javaHome}`)});
    } else {
      const { createServer } = await import('node:http');
      const { readFile } = await import('node:fs/promises');
      const source = await readFile(process.argv.at(-1), 'utf8');
      createServer((_request, response) => response.end(JSON.stringify({ cwd: process.cwd(), source })))
        .listen(Number(process.env.PORT), '127.0.0.1');
    }
  `,
  );
  const repo = await createTestRepo({
    files: {
      'sandbox/Probe.java': 'class Probe { public static void main(String[] args) {} } // baseline',
    },
  });
  const baseline = await repo.git('rev-parse', 'HEAD');
  await writeFile(join(repo.path, 'sandbox/Probe.java'), 'changed checkout');
  const { runtime, run, updates } = await fixture(baseline, toolEnv(javaBin, javaHome));
  try {
    runtime.start({ repoPath: repo.path, run, module, configuration, checks: [] });
    expect(() => runtime.start({ repoPath: repo.path, run, module, configuration, checks: [] })).toThrow(
      expect.objectContaining({ code: ErrorCode.StateTransitionInvalid }),
    );
    await vi.waitFor(() => expect(runtime.get('project')?.status).toBe('ready'), { timeout: 8_000 });
    const ready = runtime.get('project');
    if (ready?.readyUrl == null) throw new Error('expected a ready URL');
    const response = await fetch(ready.readyUrl);
    expect(await response.json()).toEqual({
      cwd: expect.stringContaining('module-trials'),
      source: expect.stringContaining('// baseline'),
    });
    expect(await listWorktrees(repo.path)).toHaveLength(2);
    await runtime.stop('project', run.id);
    expect(runtime.get('project')).toBeUndefined();
    expect(updates.at(-1)).toMatchObject({ status: 'stopped', finishedAt: expect.any(Number) });
    expect(await listWorktrees(repo.path)).toHaveLength(1);
    await expect(fetch(ready.readyUrl)).rejects.toThrow();
  } finally {
    await runtime.stopAll();
  }
});

it('passes exact JUnit arguments to the discovered build tool and rejects wildcard selectors', async () => {
  const bin = await mkdtemp(join(tmpdir(), 'module-mvn-'));
  await writeFakeExecutable(
    bin,
    'mvn',
    `console.log(JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));`,
  );
  const repo = await createTestRepo({
    files: {
      'sandbox/pom.xml': '<project />',
      'sandbox/src/test/java/example/ProbeTest.java': 'package example; class ProbeTest {}',
    },
  });
  const baseline = await repo.git('rev-parse', 'HEAD');
  const { runtime, run, updates } = await fixture(baseline, toolEnv(bin));
  const check = {
    id: 'junit',
    name: 'JUnit',
    kind: 'maven-junit' as const,
    source: 'sandbox/pom.xml',
    testClass: 'example.ProbeTest',
  };
  const javaModule: ProjectJavaModule = { ...module, build: 'maven', checks: [check] };
  const checksRun = {
    ...run,
    kind: 'checks' as const,
    status: 'running' as const,
    configurationId: null,
    checkIds: [check.id],
  };
  try {
    runtime.start({ repoPath: repo.path, run: checksRun, module: javaModule, checks: [check] });
    await vi.waitFor(() => expect(updates.at(-1)).toMatchObject({ status: 'passed' }), { timeout: 8_000 });
    expect(updates.at(-1)?.log).toContain('"argv":["test","-Dtest=example.ProbeTest"]');
    expect(updates.at(-1)?.log).toContain('sandbox');
    expect(await listWorktrees(repo.path)).toHaveLength(1);

    runtime.start({
      repoPath: repo.path,
      run: { ...checksRun, id: 'wildcard' },
      module: javaModule,
      checks: [{ ...check, testClass: 'example.*' }],
    });
    await vi.waitFor(() => expect(updates.at(-1)).toMatchObject({ id: 'wildcard', status: 'failed' }), {
      timeout: 8_000,
    });
    expect(updates.at(-1)?.log).toContain('exact JUnit class');
    expect(updates.at(-1)?.log).not.toContain('"argv"');
  } finally {
    await runtime.stopAll();
  }
});

it('模块检查中途换到旧的游离提交，第二条命令不得启动，退出与重启均保留现场', async () => {
  const repo = await createTestRepo({
    files: {
      'sandbox/pom.xml': '<project />',
      'sandbox/version.txt': 'previous',
      'sandbox/src/test/java/example/ProbeTest.java': 'package example; class ProbeTest {}',
    },
  });
  const previous = await repo.git('rev-parse', 'HEAD');
  await writeFile(join(repo.path, 'sandbox', 'version.txt'), 'reviewed');
  await repo.git('commit', '-am', 'reviewed');
  const baseline = await repo.git('rev-parse', 'HEAD');
  const bin = await mkdtemp(join(tmpdir(), 'module-switch-'));
  const trace = join(bin, 'executed');
  await writeFakeExecutable(
    bin,
    'mvn',
    `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
     import { execFileSync } from 'node:child_process';
     const version = readFileSync('version.txt', 'utf8');
     appendFileSync(${JSON.stringify(trace)}, version + '\\n');
     if (version === 'reviewed') {
       execFileSync('git', ['switch', '--detach', 'HEAD~1']);
       writeFileSync('user.txt', 'keep');
     }`,
  );
  const { runtime, run, updates } = await fixture(baseline, toolEnv(bin));
  const checks: ProjectJavaModule['checks'] = [
    { id: 'all', name: 'All', kind: 'maven-test', source: 'sandbox/pom.xml' },
    { id: 'one', name: 'One', kind: 'maven-junit', source: 'sandbox/pom.xml', testClass: 'example.ProbeTest' },
  ];
  try {
    runtime.start({
      repoPath: repo.path,
      run: { ...run, kind: 'checks', status: 'running', configurationId: null, checkIds: ['all', 'one'] },
      module: { ...module, build: 'maven', checks },
      checks,
    });
    await vi.waitFor(() => expect(updates.at(-1)?.finishedAt).toEqual(expect.any(Number)), { timeout: 8000 });
    expect.soft(await readFile(trace, 'utf8')).toBe('reviewed\n');
    expect.soft(updates.at(-1)).toMatchObject({ status: 'failed', baseline });
    await runtime.recover();
    const tree = (await listWorktrees(repo.path)).find((row) => row.branch === null);
    if (!tree) throw new Error('Expected the changed trial checkout to be preserved');
    expect(tree.commit).toBe(previous);
    expect(await readFile(join(tree.path, 'sandbox', 'user.txt'), 'utf8')).toBe('keep');
    expect(await repo.git('rev-parse', 'HEAD')).toBe(baseline);
  } finally {
    await runtime.stopAll();
  }
});

it('removes registered detached trial worktrees left by an interrupted server', async () => {
  const repo = await createTestRepo();
  const baseline = await repo.git('rev-parse', 'HEAD');
  const { runtime, locks, dataDir } = await fixture(baseline);
  const root = join(dataDir, 'module-trials');
  await createRuntimeWorktree(root, repo.path, baseline, locks);
  expect(await listWorktrees(repo.path)).toHaveLength(2);
  await runtime.recover();
  expect(await listWorktrees(repo.path)).toHaveLength(1);
  expect(await readdir(root)).toEqual([]);
});

it('检出完成时钩子已改变游离提交，不把钩子留下的提交当作原基准登记或清理', async () => {
  const repo = await createTestRepo();
  const previous = await repo.git('rev-parse', 'HEAD');
  await repo.git('commit', '--allow-empty', '-m', 'reviewed');
  const baseline = await repo.git('rev-parse', 'HEAD');
  const { runtime, locks, dataDir } = await fixture(baseline);
  const hooks = join(dataDir, 'hooks');
  await mkdir(hooks);
  await writeFile(
    join(hooks, 'post-checkout'),
    `#!/bin/sh
if test -f .git; then
  git update-ref --no-deref HEAD ${previous}
  echo keep > user.txt
fi
`,
    { mode: 0o755 },
  );
  await repo.git('config', 'core.hooksPath', hooks);
  const creating = createRuntimeWorktree(join(dataDir, 'module-trials'), repo.path, baseline, locks);
  await expect(creating).rejects.toMatchObject({ code: ErrorCode.AssistantWorkspaceUnavailable });
  await runtime.recover();
  const tree = (await listWorktrees(repo.path)).find((row) => row.branch === null);
  if (!tree) throw new Error('Expected the changed trial checkout to be preserved');
  expect(tree.commit).toBe(previous);
  expect((await readFile(join(tree.path, 'user.txt'), 'utf8')).trim()).toBe('keep');
  expect(await repo.git('rev-parse', 'HEAD')).toBe(baseline);
});

it('创建试运行目录期间主仓库被同提交的副本替换时不登记新工作树', async () => {
  const repo = await createTestRepo();
  const baseline = await repo.git('rev-parse', 'HEAD');
  const { locks, dataDir } = await fixture(baseline);
  const copy = join(dataDir, 'copy');
  await cp(repo.path, copy, { recursive: true });
  const creating = createRuntimeWorktree(join(dataDir, 'module-trials'), repo.path, baseline, locks);
  renameSync(repo.path, join(dataDir, 'previous'));
  renameSync(copy, repo.path);
  await expect(creating).rejects.toMatchObject({ code: ErrorCode.AssistantWorkspaceUnavailable });
  expect(await listWorktrees(repo.path)).toHaveLength(1);
});

it('升级后只清理旧记录中可核实的模块试运行检出，保留已切换分支的工作树', async () => {
  const repo = await createTestRepo();
  const baseline = await repo.git('rev-parse', 'HEAD');
  const { runtime, dataDir } = await fixture(baseline);
  const root = join(dataDir, 'module-trials');
  await mkdir(root, { recursive: true });
  const clean = await mkdtemp(join(root, 'trial-'));
  const keep = await mkdtemp(join(root, 'trial-'));
  for (const scratch of [clean, keep]) {
    await writeFile(join(scratch, 'repository'), repo.path);
    const args = scratch === clean ? ['--detach'] : ['-b', 'new-owner'];
    await repo.git('worktree', 'add', ...args, '--', join(scratch, 'checkout'), baseline);
  }
  await runtime.recover();
  expect(existsSync(clean)).toBe(false);
  expect(existsSync(join(keep, 'checkout'))).toBe(true);
  expect(await listWorktrees(repo.path)).toHaveLength(2);
});

it.each(['repository', 'journal-v1'])(
  '旧登记不凭现有游离 HEAD 回收改过提交、缺失创建证据或含私人文件的检出（%s）',
  async (format) => {
    const repo = await createTestRepo({ files: { '.gitignore': '.env\n' } });
    await repo.git('commit', '--allow-empty', '-m', 'reviewed');
    const baseline = await repo.git('rev-parse', 'HEAD');
    const { runtime, dataDir } = await fixture(baseline);
    const root = join(dataDir, 'module-trials');
    await mkdir(root, { recursive: true });
    const paths = new Map<string, string>();
    for (const kind of ['clean', 'changed', 'private', 'no-log']) {
      const scratch = await realpath(await mkdtemp(join(root, 'trial-')));
      const dir = join(scratch, 'checkout');
      if (kind === 'no-log') await repo.git('config', 'core.logAllRefUpdates', 'false');
      await repo.git('worktree', 'add', '--detach', '--', dir, baseline);
      if (format === 'repository') await writeFile(join(scratch, 'repository'), repo.path);
      else {
        const identity = checkoutIdentity(dir);
        if (!identity) throw new Error('Missing checkout identity');
        await writeFile(
          join(scratch, 'journal.json'),
          JSON.stringify({ version: 1, repoPath: repo.path, source: checkoutIdentity(repo.path), identity }),
        );
      }
      if (kind === 'changed') await repo.git('-C', dir, 'switch', '--detach', 'HEAD~1');
      if (kind === 'private') await writeFile(join(dir, '.env'), 'private');
      paths.set(kind, dir);
    }
    await runtime.recover();
    for (const [kind, dir] of paths) {
      expect.soft(existsSync(join(dir, '.git')), kind).toBe(kind !== 'clean');
      if (kind === 'private') expect.soft(existsSync(join(dir, '.env'))).toBe(true);
    }
    expect(await listWorktrees(repo.path)).toHaveLength(4);
  },
);

it.each(['stop', 'restart'])('模块试运行检出被同路径目录替换时保留新内容与登记（%s）', async (action) => {
  const repo = await createTestRepo();
  const baseline = await repo.git('rev-parse', 'HEAD');
  const { runtime, locks, dataDir } = await fixture(baseline);
  const checkout = await createRuntimeWorktree(join(dataDir, 'module-trials'), repo.path, baseline, locks);
  const moved = join(dataDir, 'previous');
  await rename(checkout.path, moved);
  await mkdir(checkout.path);
  await writeFile(join(checkout.path, '.git'), await readFile(join(moved, '.git')));
  const marker = join(checkout.path, 'user.txt');
  await writeFile(marker, 'new directory');
  if (action === 'stop') {
    await expect.soft(checkout.remove()).rejects.toMatchObject({ code: ErrorCode.AssistantWorkspaceUnavailable });
  } else {
    await runtime.recover();
  }
  expect.soft(existsSync(marker)).toBe(true);
  expect.soft(await listWorktrees(repo.path)).toHaveLength(2);
});

it('automatically interrupts a running check and releases its detached worktree', async () => {
  const bin = await mkdtemp(join(tmpdir(), 'module-hanging-mvn-'));
  await writeFakeExecutable(bin, 'mvn', `console.log('test process started'); setInterval(() => {}, 1000);`);
  const repo = await createTestRepo({ files: { 'sandbox/pom.xml': '<project />' } });
  const baseline = await repo.git('rev-parse', 'HEAD');
  const clock = createFakeClock();
  const { runtime, run, updates } = await fixture(baseline, toolEnv(bin), clock);
  const check = { id: 'maven', name: 'Maven', kind: 'maven-test' as const, source: 'sandbox/pom.xml' };
  const javaModule: ProjectJavaModule = { ...module, build: 'maven', checks: [check] };
  const checksRun = {
    ...run,
    kind: 'checks' as const,
    status: 'running' as const,
    configurationId: null,
    checkIds: [check.id],
  };
  try {
    runtime.start({ repoPath: repo.path, run: checksRun, module: javaModule, checks: [check] });
    await vi.waitFor(() => expect(runtime.get(run.projectId)?.log).toContain('test process started'), {
      timeout: 8_000,
    });
    clock.advance(10 * 60_000);
    await vi.waitFor(() => expect(updates.at(-1)).toMatchObject({ status: 'interrupted' }), { timeout: 8_000 });
    expect(updates.at(-1)?.log).toContain('time limit');
    expect(await listWorktrees(repo.path)).toHaveLength(1);
  } finally {
    await runtime.stopAll();
  }
});

it('rejects a run supplied in an invalid initial or terminal state without creating a checkout', async () => {
  const repo = await createTestRepo();
  const baseline = await repo.git('rev-parse', 'HEAD');
  const { runtime, run } = await fixture(baseline);
  for (const status of ['running', 'ready', 'stopped'] as const) {
    expect(() =>
      runtime.start({ repoPath: repo.path, run: { ...run, status }, module, configuration, checks: [] }),
    ).toThrow(expect.objectContaining({ code: ErrorCode.StateTransitionInvalid }));
  }
  expect(runtime.get(run.projectId)).toBeUndefined();
  expect(await listWorktrees(repo.path)).toHaveLength(1);
  await runtime.stopAll();
});
