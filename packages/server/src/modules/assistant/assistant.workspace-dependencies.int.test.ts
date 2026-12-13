import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import {
  AssistantPage,
  abortAssistantOp,
  ErrorCode,
  DevelopmentWorkspaceKind as Kind,
  listDevelopmentWorkspacesOp,
  openDevelopmentConversationOp,
  releaseDevelopmentWorkspaceOp,
  sendAssistantMessageOp,
} from '@aw/shared';
import { execa } from 'execa';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { addProject } from '../../../test/helpers/tasks.ts';
import { listWorktrees, runGit } from '../git/index.ts';

let app: TestApp;
beforeEach(async () => {
  app = await createTestApp();
});
afterEach(async () => app.close());

async function open(projectId: string) {
  const { body } = await app.call(openDevelopmentConversationOp, { projectId, kind: Kind.Isolated });
  if (!body.workspace) throw new Error('Missing isolated workspace');
  const { directory, id, branch, baseSha } = body.workspace;
  const inspect = async () => {
    const response = await app.call(listDevelopmentWorkspacesOp, { projectId });
    expect(response.status).toBe(200);
    const item = response.body.items.find((entry) => entry.id === id);
    if (!item) throw new Error('Missing workspace preview');
    return item;
  };
  const release = (outputsRevision?: string) => app.call(releaseDevelopmentWorkspaceOp, { id, outputsRevision });
  return { directory, conversation: body.id, branch, baseSha, inspect, release };
}

it('离线安装真实 TypeScript 后可以一次释放，编译后可发现同名改写、新增资料和占用', async () => {
  const { project, repo } = await addProject(app, {
    files: {
      '.gitignore': 'node_modules/\ndist/\n',
      'package.json': '{"name":"demo","version":"1.0.0","dependencies":{"typescript":"file:typescript-6.0.3.tgz"}}',
      'app.ts': 'export const answer: number = 42;\n',
    },
  });
  const flags = ['--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--cache', join(app.dataDir, 'cache')];
  const cwd = repo.path;
  await execa('npm', ['pack', await realpath('node_modules/typescript'), ...flags], { cwd });
  await execa('npm', ['install', '--package-lock-only', ...flags], { cwd });
  await repo.git('add', 'package-lock.json', 'typescript-6.0.3.tgz');
  await repo.git('commit', '-m', 'Lock offline TypeScript archive');
  const first = await open(project.id);
  const other = await open(project.id);
  const { directory, inspect, release } = first;
  const neighbor = join(other.directory, 'user.md');
  await writeFile(neighbor, '隔壁分支的资料');
  await execa('npm', ['ci', ...flags], { cwd: directory });
  const clean = await inspect();
  expect(clean.changes).toEqual([]);
  expect((await release(clean.outputsRevision)).status).toBe(204);
  expect(clean).toMatchObject({ ignored: [], outputs: ['node_modules/'] });
  expect(existsSync(directory)).toBe(false);
  expect(await readFile(neighbor, 'utf8')).toBe('隔壁分支的资料');
  expect(await repo.git('rev-parse', String(first.branch))).toBe(first.baseSha);
  expect((await listWorktrees(cwd)).map((tree) => tree.path)).toEqual([cwd, other.directory]);

  await rename(neighbor, join(cwd, 'user.md'));
  const dir = other.directory;
  await execa('npm', ['ci', ...flags], { cwd: dir });
  await execa(process.execPath, ['node_modules/typescript/bin/tsc', '--outDir', 'dist', '--skipLibCheck', 'app.ts'], {
    cwd: dir,
  });
  expect(await readFile(join(dir, 'dist/app.js'), 'utf8')).toContain('42');
  const summary = await other.inspect();
  expect(summary).toMatchObject({ ignored: [], changes: [], outputs: ['dist/', 'node_modules/'] });
  const blocked = async () => {
    const result = await other.release(summary.outputsRevision);
    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ error: { code: ErrorCode.AssistantWorkspaceBusy } });
  };
  const lib = 'node_modules/typescript/lib';
  const entry = `${lib}/tsc.js`;
  const original = await readFile(join(dir, entry));
  const extra = [`${lib}/.env`, `${lib}/account.js`, `${lib}/notes.json`];
  for (const file of extra) await writeFile(join(dir, file), '私有资料');
  await writeFile(join(dir, entry), '用户改写');
  await blocked();
  expect((await other.inspect()).ignored).toEqual([...extra, entry]);
  for (const file of extra) {
    expect(await readFile(join(dir, file), 'utf8')).toBe('私有资料');
    await rename(join(dir, file), join(cwd, file.replaceAll('/', '-')));
  }
  await blocked();
  expect(await readFile(join(dir, entry), 'utf8')).toBe('用户改写');
  await writeFile(join(dir, entry), original);
  const embedded = join(dir, lib, 'embedded');
  await mkdir(embedded);
  await runGit(['init', '-q', '-b', 'main'], { cwd: embedded });
  await blocked();
  expect(existsSync(join(embedded, '.git'))).toBe(true);
  await rename(embedded, join(cwd, 'embedded'));
  const source = await readFile(join(dir, 'app.ts'));
  await writeFile(join(dir, 'app.ts'), '尚未提交的修改');
  await blocked();
  expect(await readFile(join(dir, 'app.ts'), 'utf8')).toBe('尚未提交的修改');
  await writeFile(join(dir, 'app.ts'), source);
  app.fake.enqueue(script().hang());
  const id = other.conversation;
  expect(
    (await app.call(sendAssistantMessageOp, { id, text: '分析', context: { page: AssistantPage.Home, params: {} } }))
      .status,
  ).toBe(200);
  await blocked();
  await app.call(abortAssistantOp, { id });
  expect((await other.release(summary.outputsRevision)).status).toBe(204);
  expect(existsSync(dir)).toBe(false);
  expect(await repo.git('rev-parse', String(other.branch))).toBe(other.baseSha);
});

it('锁定的归档损坏时按包保留未证实的文件，不阻断工作区列表', async () => {
  const broken = 'broken archive';
  const pkg = { resolved: 'file:lib.tgz', integrity: `sha512-${createHash('sha512').update(broken).digest('base64')}` };
  const { project } = await addProject(app, {
    files: {
      '.gitignore': 'node_modules/\n',
      'package.json': '{"name":"demo","version":"1.0.0"}',
      'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/lib': pkg } }),
      'lib.tgz': broken,
    },
  });
  const { directory, inspect, release } = await open(project.id);
  const dir = join(directory, 'node_modules/lib');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'package.json'), '{}');
  await writeFile(join(dir, 'index.js'), '用户内容');
  const summary = await inspect();
  expect(summary.ignored).toEqual(['node_modules/lib/']);
  expect((await release(summary.outputsRevision)).status).toBe(409);
  expect(await readFile(join(dir, 'index.js'), 'utf8')).toBe('用户内容');
});

it('pnpm 10 离线安装从独立 store 校验每个包文件，不跟随入口链接、不误删改写或新增的脚本', async () => {
  const { project, repo } = await addProject(app, {
    files: {
      '.gitignore': 'node_modules/\n',
      'package.json': '{"name":"demo","version":"1.0.0","dependencies":{"typescript":"file:typescript-6.0.3.tgz"}}',
    },
  });
  await execa(
    'npm',
    [
      'pack',
      await realpath('node_modules/typescript'),
      '--offline',
      '--ignore-scripts',
      '--cache',
      join(app.dataDir, 'cache'),
    ],
    { cwd: repo.path },
  );
  const flags = [
    'install',
    '--store-dir',
    join(app.dataDir, 'store'),
    '--offline',
    '--ignore-scripts',
    '--package-import-method=copy',
  ];
  await execa('pnpm', [...flags, '--lockfile-only'], { cwd: repo.path });
  await repo.git('add', 'pnpm-lock.yaml', 'typescript-6.0.3.tgz');
  await repo.git('commit', '-m', 'Lock pnpm package');
  const { directory, inspect, release } = await open(project.id);
  await execa('pnpm', [...flags, '--frozen-lockfile'], { cwd: directory });
  const folder = await realpath(join(directory, 'node_modules/typescript'));
  const entry = join(folder, 'lib', 'tsc.js');
  const original = await readFile(entry);
  const before = await inspect();
  expect(before.ignored).toEqual([]);
  expect(before.outputs).toEqual(['node_modules/']);
  const launcher = join(directory, 'node_modules/.bin/tsc');
  const wrapper = await readFile(launcher);
  await writeFile(launcher, Buffer.concat([wrapper, Buffer.from('# 个人说明\n')]));
  expect((await release(before.outputsRevision)).status).toBe(409);
  expect((await inspect()).ignored).toEqual(['node_modules/.bin/tsc']);
  await writeFile(launcher, wrapper.toString().replace('\n\n', '\n# 本地脚本改动\n\n'));
  expect((await inspect()).ignored).toEqual(['node_modules/.bin/tsc']);
  await writeFile(launcher, wrapper);
  const file = join(folder, 'lib', 'other.js');
  await writeFile(entry, '用户改写');
  await writeFile(file, '用户新增');
  expect((await release(before.outputsRevision)).status).toBe(409);
  expect((await inspect()).ignored).toEqual(
    [file, entry].map((path) => relative(directory, path).split(sep).join('/')),
  );
  expect(await readFile(entry, 'utf8')).toBe('用户改写');
  await writeFile(entry, original);
  await rename(file, join(repo.path, 'other.js'));
  expect((await release(before.outputsRevision)).status).toBe(204);
  expect(existsSync(directory)).toBe(false);
});
