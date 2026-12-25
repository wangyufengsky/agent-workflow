import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createProjectOp, ErrorCode } from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import type { TestRepo } from '../../../test/helpers/git.ts';
import { addProject } from '../../../test/helpers/tasks.ts';
import { createRepoLocks, prepareTrial } from '../git/index.ts';

let t: TestApp;
beforeEach(async () => {
  t = await createTestApp();
});
afterEach(() => t.close());

it('应用只保留数据目录内两种试运行位置，其他同名独立检出仍可作为项目', async () => {
  const { repo } = await addProject(t);
  const modulePath = join('module-trials', 'trial-aB123c', 'checkout');
  const runtimePath = join('runtime-checks', randomUUID(), 'worktree');
  for (const [index, path] of [modulePath, runtimePath, join('unrelated', modulePath)].entries()) {
    const repoPath = join(t.dataDir, path);
    await repo.git('worktree', 'add', '-b', `trial-${index}`, '--', repoPath, 'main');
    const result = await t.call(createProjectOp, { repoPath });
    if (index === 2) expect(result.status).toBe(201);
    else expect(result.raw.json()).toMatchObject({ error: { code: ErrorCode.ProjectAlreadyExists } });
  }
});

it('两类试运行不沿数据子目录的链接清理其他位置的旧登记', async () => {
  const { repo } = await addProject(t);
  const dataDir = t.dataDir;
  await t.close();
  const checks = [
    {
      base: 'runtime-checks',
      id: randomUUID(),
      checkout: 'worktree',
      file: 'journal.json',
      text: JSON.stringify({ repoPath: repo.path }),
    },
    { base: 'module-trials', id: 'trial-aB123c', checkout: 'checkout', file: 'repository', text: repo.path },
  ];
  for (const { base, id, checkout, file, text } of checks) {
    const parent = join(dataDir, base);
    const unrelated = join(dataDir, `other-${base}`);
    await rename(parent, unrelated);
    await symlink(unrelated, parent, 'junction');
    const root = join(unrelated, id);
    await mkdir(root);
    await writeFile(join(root, file), text);
    await repo.git('worktree', 'add', '--detach', '--', join(root, checkout), 'main');
    await writeFile(join(root, checkout, 'keep'), 'unrelated');
  }
  t = await createTestApp({ dataDir });
  for (const { base, id, checkout } of checks) {
    expect(existsSync(join(dataDir, `other-${base}`, id, checkout, 'keep'))).toBe(true);
  }
});

async function registeredTrial(dataDir: string, repo: TestRepo) {
  const root = join(dataDir, 'runtime-checks', randomUUID());
  await mkdir(root, { recursive: true });
  const trial = await prepareTrial(
    { createRoot: async () => root, name: 'worktree', locks: createRepoLocks() },
    repo.path,
  );
  const baseline = await repo.git('rev-parse', 'main');
  await repo.git('worktree', 'add', '--detach', '--', trial.path, baseline);
  await trial.record(baseline);
  return { root, path: trial.path };
}

it('环境检查重启按原提交回收临时目录，主分支前进不影响清理，改到其他游离提交则保留', async () => {
  const { repo } = await addProject(t);
  const dataDir = t.dataDir;
  await t.close();
  const { path: original } = await registeredTrial(dataDir, repo);
  const { path: changed } = await registeredTrial(dataDir, repo);
  await repo.git('commit', '--allow-empty', '-m', 'main advanced');
  const next = await repo.git('rev-parse', 'main');
  await repo.git('-C', changed, 'switch', '--detach', next);
  await writeFile(join(changed, 'keep'), 'changed checkout');
  t = await createTestApp({ dataDir });
  expect(existsSync(original)).toBe(false);
  expect(await readFile(join(changed, 'keep'), 'utf8')).toBe('changed checkout');
  expect(await repo.git('-C', changed, 'rev-parse', 'HEAD')).toBe(next);
  expect(t.logs.filter((line) => line.msg === 'project runtime workspace recovery failed')).toHaveLength(1);
});

it('环境检查重启保留新版登记后被替换的目录与旧版未通过登记核实的目录', async () => {
  const { repo } = await addProject(t);
  const dataDir = t.dataDir;
  await t.close();
  const trial = await registeredTrial(dataDir, repo);
  const previous = join(dataDir, 'previous');
  await rename(trial.path, previous);
  await mkdir(trial.path);
  await writeFile(join(trial.path, '.git'), await readFile(join(previous, '.git')));
  await writeFile(join(trial.path, 'keep'), 'new directory');
  const legacy = join(dataDir, 'runtime-checks', randomUUID());
  await mkdir(join(legacy, 'worktree'), { recursive: true });
  await writeFile(join(legacy, 'journal.json'), JSON.stringify({ repoPath: repo.path }));
  await writeFile(join(legacy, 'worktree', 'keep'), 'unregistered');
  // 外观相近、并非应用分配的任务 ID，不能仅因登记文件和 Git 目录齐全而被清理。
  const unrelated = join(dataDir, 'runtime-checks', 'a'.repeat(36));
  await mkdir(unrelated, { recursive: true });
  await writeFile(join(unrelated, 'journal.json'), JSON.stringify({ repoPath: repo.path }));
  await repo.git('worktree', 'add', '--detach', '--', join(unrelated, 'worktree'), 'main');
  await writeFile(join(unrelated, 'worktree', 'keep'), 'unrelated');
  t = await createTestApp({ dataDir });
  for (const dir of [trial.root, legacy, unrelated]) {
    expect(existsSync(join(dir, 'worktree', 'keep'))).toBe(true);
    expect(existsSync(join(dir, 'journal.json'))).toBe(true);
  }
  expect(t.logs.filter((line) => line.msg === 'project runtime workspace recovery failed')).toHaveLength(2);
});
