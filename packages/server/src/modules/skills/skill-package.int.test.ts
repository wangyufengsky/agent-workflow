import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  createSkillOp,
  deleteSkillOp,
  discoverSkillsOp,
  ErrorCode,
  getSkillCatalogOp,
  getSkillVersionOp,
  listRolesOp,
  listSkillsOp,
  previewSkillOp,
  setProjectSkillBindingOp,
  setSkillScopeOp,
  updateSkillOp,
} from '@aw/shared';
import JSZip from 'jszip';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

const entry = (name: string, body = '正文') =>
  `---\nname: ${name}\ndescription: 资料核对\nmetadata:\n  label: 示例\n---\n\n${body}`;
const data = (path: string, text: string) => ({ path, data: Buffer.from(text).toString('base64') });
let app: TestApp;

beforeEach(async () => {
  app = await createTestApp();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await app.close();
});

it('目录预览不入库，保存后重启仍能读取完整历史，并保留绑定版本', async () => {
  const source = entry('report', '长正文'.repeat(5000));
  const bytes = Buffer.alloc(1024 * 1024, 0xff);
  const files = [
    data('scripts/build.py', 'print("脚本")'),
    data('references/数据 核对.md', '资料'),
    { path: 'assets/frame.bin', data: bytes.toString('base64') },
  ];
  const preview = await app.call(previewSkillOp, {
    input: {
      files: [data('source/SKILL.md', source), ...files.map((file) => ({ ...file, path: `source/${file.path}` }))],
    },
  });
  expect(preview.body.items).toEqual([{ source, name: 'report', files, origin: 'source' }]);
  expect((await app.call(listSkillsOp, {})).body.items).toEqual([]);
  const saved = await app.call(createSkillOp, { source, files, origin: 'source' });
  expect(saved.status).toBe(201);
  const { id } = saved.body;
  const directory = join(app.dataDir, 'skills', id);
  expect(await readFile(join(directory, '1', 'assets/frame.bin'))).toEqual(bytes);
  expect((await app.call(updateSkillOp, { id, source, files, baseVersion: 1 })).body.version).toBe(1);
  const updated = await app.call(updateSkillOp, {
    id,
    source,
    files: [data('references/新资料', '新')],
    baseVersion: 1,
  });
  expect(updated.body.version).toBe(2);
  expect((await app.call(updateSkillOp, { id, source, baseVersion: 1 })).body).toMatchObject({
    error: { code: ErrorCode.SkillInvalid },
  });
  await app.close();
  app = await createTestApp({ dataDir: app.dataDir });
  expect((await app.call(getSkillVersionOp, { id, version: 1 })).body).toEqual({
    source,
    files,
    origin: 'source',
    versions: [2, 1],
    name: 'report',
  });
  expect((await app.call(getSkillVersionOp, { id, version: 2 })).body.files).toEqual([data('references/新资料', '新')]);
  expect((await app.call(deleteSkillOp, { id })).status).toBe(204);
  expect(await readFile(join(directory, '1', 'references/数据 核对.md'), 'utf8')).toBe('资料');
  expect((await app.call(listSkillsOp, {})).body.items).toEqual([]);
  expect((await app.call(updateSkillOp, { id, source })).body).toMatchObject({
    error: { code: ErrorCode.SkillNotFound },
  });
  await app.call(createSkillOp, { source: entry('report', '同名新包') });
  await app.close();
  app = await createTestApp({ dataDir: app.dataDir });
  const history = await app.call(getSkillVersionOp, { id, version: 1 });
  expect(history.status).toBe(200);
  expect(history.body).toEqual({ source, files, origin: 'source', versions: [2, 1], name: 'report' });
});

it('先列出 ZIP 中的多个入口再分别导入，拦截越界路径和符号链接', async () => {
  const archive = new JSZip();
  archive
    .file('one/SKILL.md', entry('first'))
    .file('one/logo.bin', Buffer.from([0, 255]))
    .file('two/SKILL.md', entry('second'));
  const preview = async () =>
    app.call(previewSkillOp, {
      input: {
        zip: await archive.generateAsync({ type: 'base64', platform: 'UNIX', compression: 'DEFLATE' }),
        filename: 'group.zip',
      },
    });
  const result = await preview();
  expect(result.body.items).toMatchObject([
    { name: 'first', files: [{ path: 'logo.bin', data: 'AP8=' }] },
    { name: 'second', files: [] },
  ]);
  archive.folder('one/logo.bin');
  expect((await preview()).body).toMatchObject({
    error: { code: ErrorCode.SkillInvalid, details: { path: 'one/logo.bin', reason: 'conflict' } },
  });
  archive.remove('one/logo.bin/');
  archive.file('one/resource', '../two/SKILL.md', { unixPermissions: 0o120777 });
  expect((await preview()).body).toMatchObject({
    error: { code: ErrorCode.SkillInvalid, details: { path: 'one/resource', reason: 'link' } },
  });
  archive.remove('one/resource');
  archive.file('../invalid', 'bad', { createFolders: false });
  expect((await preview()).body).toMatchObject({
    error: { code: ErrorCode.SkillInvalid, details: { path: '../invalid', reason: 'path' } },
  });
});

it('拒绝越界、重复目标和目录冲突，不影响现有版本', async () => {
  const source = entry('original');
  const {
    body: { id },
  } = await app.call(createSkillOp, { source });
  for (const names of [['../escape'], ['/abs'], ['x\\file'], ['SKILL.md'], ['x', 'x'], ['a/b/c', 'a'], ['x', 'x/y']]) {
    const result = await app.call(updateSkillOp, {
      id,
      source: entry('changed'),
      files: names.map((path) => data(path, 'bad')),
    });
    expect(result.body).toMatchObject({ error: { code: ErrorCode.SkillInvalid, details: { path: names.at(-1) } } });
  }
  expect(await readdir(join(app.dataDir, 'skills', id))).toEqual(['1']);
  expect((await app.call(listSkillsOp, {})).body.items).toMatchObject([{ version: 1, name: 'original' }]);
});

it('发现用户与项目的单复数目录和同名包；选择和授权绑定仅影响该项目', async () => {
  const { project, repo } = await addProject(app);
  const other = await addProject(app);
  const home = join(app.dataDir, 'home');
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('XDG_CONFIG_HOME', join(home, '.config'));
  const names = ['.opencode/skills', '.opencode/skill', '.claude/skills', '.agents/skills'];
  for (const prefix of names) {
    for (const root of [home, repo.path]) {
      const path = join(
        root,
        root === home ? prefix.replace('.opencode', '.config/opencode') : prefix,
        'team',
        'local',
      );
      await mkdir(path, { recursive: true });
      await writeFile(join(path, 'SKILL.md'), entry('example', prefix));
    }
  }
  const projectId = project.id;
  for (const input of [{}, { projectId }]) {
    const discovered = (await app.call(discoverSkillsOp, input)).body;
    expect(discovered.issues).toEqual([]);
    expect(discovered.items.map((item) => [item.location, item.conflict])).toEqual(
      names.map((prefix) => [`${prefix}/team/local`, true]),
    );
    for (const { location } of discovered.items) {
      const preview = await app.call(previewSkillOp, { input: { location, ...input } });
      expect(preview.body.items).toMatchObject([{ origin: location, name: 'example', ...input }]);
    }
  }
  expect((await app.call(listSkillsOp, {})).body.items).toEqual([]);
  const input = { projectId, location: '.agents/skills/team/local' };
  const [draft] = (await app.call(previewSkillOp, { input })).body.items;
  if (!draft) throw new Error('Missing preview');
  expect(draft.source).toEqual(entry('example', '.agents/skills'));
  const {
    body: { id },
  } = await app.call(createSkillOp, draft);
  const scope = {
    id,
    assistantEnabled: false,
    assistantAuto: true,
    bindings: [{ projectId, workflowKey: 'feature', roleIds: null }],
  };
  expect((await app.call(setSkillScopeOp, scope)).body).toEqual(scope);
  expect((await app.call(getSkillCatalogOp, {})).body.scopes).toEqual([scope]);
  expect(
    (await app.call(setProjectSkillBindingOp, { projectId: other.project.id, workflowKey: 'feature', skillIds: [id] }))
      .body,
  ).toMatchObject({ error: { code: ErrorCode.SkillAssistantDisabled } });
  const roles = (await app.call(listRolesOp, {})).body.items.filter((r) => r.key === 'developer');
  for (const target of [null, other.project.id]) {
    expect(
      (
        await app.call(setSkillScopeOp, {
          ...scope,
          bindings: [{ projectId: target, roleIds: roles.map((r) => r.id) }],
        })
      ).body,
    ).toMatchObject({ error: { code: ErrorCode.SkillAssistantDisabled } });
  }
  expect((await app.call(getSkillCatalogOp, {})).body.scopes).toEqual([scope]);
  await symlink(other.repo.path, join(repo.path, input.location, 'outside'), 'junction');
  expect((await app.call(previewSkillOp, { input })).body).toMatchObject({ error: { code: ErrorCode.SkillInvalid } });
});

it('旧单文件保留原 ID、版本、开关，编辑后可查看原文', async () => {
  await app.close();
  const db = new DatabaseSync(join(app.dataDir, 'app.db'));
  const id = randomUUID();
  const source = entry('old');
  db.prepare('INSERT INTO user_skills(id,name,description,source,version,assistant_enabled) VALUES(?,?,?,?,?,?)').run(
    id,
    'old',
    '资料核对',
    source,
    7,
    0,
  );
  db.close();
  app = await createTestApp({ dataDir: app.dataDir });
  expect((await app.call(updateSkillOp, { id, source: entry('new') })).body).toMatchObject({
    version: 8,
    assistantEnabled: false,
  });
  expect((await app.call(getSkillVersionOp, { id, version: 7 })).body).toMatchObject({ source, versions: [8, 7] });
  expect((await app.call(getSkillVersionOp, { id, version: 6 })).body).toMatchObject({
    error: { code: ErrorCode.SkillNotFound },
  });
});

it('按来源递归发现和预览团队目录，报告坏入口、循环和越界链接，不影响其他包', async () => {
  const { project, repo } = await addProject(app);
  const { repo: outside } = await addProject(app);
  const base = join(repo.path, '.opencode', 'skills');
  const location = '.opencode/skills/team/review';
  const tool = join(repo.path, location);
  await mkdir(join(tool, 'references'), { recursive: true });
  await writeFile(join(tool, 'SKILL.md'), entry('team-review'));
  await writeFile(join(tool, 'references', 'review.md'), '核对清单');
  await mkdir(join(base, 'broken'));
  await writeFile(join(base, 'broken', 'SKILL.md'), '---\nname: [\n---\n正文');
  await symlink(base, join(base, 'team', 'back'), 'junction');
  await mkdir(join(outside.path, 'review'));
  await writeFile(join(outside.path, 'review', 'SKILL.md'), entry('external-review'));
  await symlink(outside.path, join(base, 'external'), 'junction');
  const projectId = project.id;
  const { body: found } = await app.call(discoverSkillsOp, { projectId });
  expect(found.items).toMatchObject([{ name: 'team-review', location, projectId }]);
  expect(found.issues).toEqual(
    expect.arrayContaining([
      { path: '.opencode/skills/broken/SKILL.md', reason: 'yaml' },
      { path: '.opencode/skills/team/back', reason: 'cycle' },
      { path: '.opencode/skills/external', reason: 'outside' },
    ]),
  );
  const preview = await app.call(previewSkillOp, { input: { projectId, location } });
  expect(preview.body.items).toEqual([
    {
      name: 'team-review',
      source: entry('team-review'),
      files: [data('references/review.md', '核对清单')],
      origin: location,
      projectId,
    },
  ]);
  const escaped = await app.call(previewSkillOp, {
    input: { projectId, location: '.opencode/skills/external/review' },
  });
  expect(escaped.body).toMatchObject({ error: { code: ErrorCode.SkillInvalid, details: { reason: 'outside' } } });
  const bad = await app.call(previewSkillOp, { input: { files: [data('team/broken/SKILL.md', 'not a skill')] } });
  expect(bad.body).toMatchObject({
    error: { code: ErrorCode.SkillInvalid, details: { path: 'team/broken/SKILL.md', reason: 'frontmatter' } },
  });
});
