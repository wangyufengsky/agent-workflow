import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  ATTACHMENT_BYTES_MAX,
  ATTACHMENTS_PER_INPUT_MAX,
  compactAssistantOp,
  createConversationOp,
  ErrorCode,
  getAssistantContextOp,
  getAssistantTodosOp,
  getAssistantTurnDiffOp,
  getWorkspaceChangesOp,
  getWorkspaceDiffOp,
  listAssistantAttachmentsOp,
  listWorkspaceFilesOp,
  openDevelopmentConversationOp,
  readWorkspaceFileOp,
  ServerEventType,
  sendAssistantMessageOp,
  updateSettingsOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

let t: TestApp;
beforeEach(async () => {
  t = await createTestApp();
});
afterEach(() => t.close());

async function open(projectId: string, kind: 'direct' | 'isolated' = 'direct') {
  const result = await t.call(openDevelopmentConversationOp, { projectId, kind });
  expect(result.status).toBe(201);
  const { id, workspace } = result.body;
  if (!workspace) throw new Error('Expected a development workspace');
  return { root: workspace.directory, scope: { id, workspaceId: workspace.id } };
}

it('工作区树与检索使用实际目录，发送指定行后原始选区不变，版本漂移和跨工作区引用均拒绝', async () => {
  const path = '源 码/测试 [1].ts';
  const { repo, project } = await addProject(t, {
    files: { [path]: '第一行\r\n第二行\r\n第三行\n', '.gitignore': 'hidden/\n' },
  });
  const { scope, root } = await open(project.id, 'isolated');
  await writeFile(join(repo.path, path), '另外一个工作区\n');
  await mkdir(join(root, 'hidden'));
  await writeFile(join(root, 'hidden', '测试.ts'), 'ignored');
  const list = (await t.call(listWorkspaceFilesOp, scope)).body.items;
  expect(list).toContainEqual({ path: '源 码', directory: true });
  expect(list.map((item) => item.path)).not.toContain('hidden');
  expect((await t.call(listWorkspaceFilesOp, { ...scope, path: '源 码' })).body.items).toEqual([
    { path, directory: false },
  ]);
  expect((await t.call(listWorkspaceFilesOp, { ...scope, q: '测试' })).body.items).toEqual([
    { path, directory: false },
  ]);
  const preview = (await t.call(readWorkspaceFileOp, { ...scope, path })).body;
  if (preview.kind !== 'text') throw new Error('Expected text');
  expect(preview.content).toContain('第二行');
  const { id, workspaceId } = scope;
  const ref = { workspaceId, path, version: preview.version, lines: { from: 2, to: 2 } };
  const message = { id, text: '分析所选内容', context: { page: 'home' as const, params: {} }, workspaceFiles: [ref] };
  const other = await open(project.id);
  expect((await t.call(sendAssistantMessageOp, { ...message, id: other.scope.id })).body).toMatchObject({
    error: { code: ErrorCode.AssistantWorkspaceUnavailable },
  });
  expect(
    (await t.call(sendAssistantMessageOp, { ...message, workspaceFiles: [{ ...ref, lines: { from: 1, to: 4 } }] }))
      .body,
  ).toMatchObject({ error: { code: ErrorCode.AttachmentSourceInvalid } });
  const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
  expect((await t.call(sendAssistantMessageOp, message)).status).toBe(200);
  await idle;
  expect(t.fake.prompts.at(-1)?.text).toContain('第二行');
  expect(t.fake.prompts.at(-1)?.text).not.toContain('第三行');
  await writeFile(join(root, path), '修改后的行\n');
  expect((await t.call(sendAssistantMessageOp, message)).body).toMatchObject({
    error: { code: ErrorCode.WorkspaceFileChanged },
  });
  const attachments = (await t.call(listAssistantAttachmentsOp, { id })).body.items;
  expect(attachments).toMatchObject([{ name: '测试 [1].ts:2-2', origin: ref }]);
  expect((await t.request({ method: 'GET', url: `/attachments/${attachments[0]?.id}/content` })).body).toBe('第二行\n');
  // 不能通过已保存的附件 ID 在另一个工作区重用原目录中的引用。
  const forwarded = await t.call(sendAssistantMessageOp, {
    id: other.scope.id,
    text: '分析来源',
    context: message.context,
    attachmentIds: attachments.map((attachment) => attachment.id),
  });
  expect(forwarded.body).toMatchObject({ error: { code: ErrorCode.AssistantWorkspaceUnavailable } });
  await rm(join(root, path));
  expect((await t.call(sendAssistantMessageOp, message)).body).toMatchObject({
    error: { code: ErrorCode.AttachmentSourceInvalid },
  });
});

it('二进制和过大文件说明原因，不向会话暴露忽略路径、绝对路径、仓库内部数据及越界链接', async () => {
  const { project } = await addProject(t, { files: { '.gitignore': 'ignored.txt\n' } });
  const { scope, root } = await open(project.id);
  await writeFile(join(root, 'data.bin'), Buffer.from([1, 0, 2]));
  await writeFile(join(root, 'big.txt'), Buffer.alloc(ATTACHMENT_BYTES_MAX + 1));
  await writeFile(join(root, 'ignored.txt'), 'private');
  await writeFile(join(t.dataDir, 'synthetic-outside.txt'), 'outside');
  await mkdir(join(root, 'nested', '.git'), { recursive: true });
  await writeFile(join(root, 'nested', '.git', 'config'), 'internal');
  await symlink(t.dataDir, join(root, 'out'), 'junction');
  expect((await t.call(readWorkspaceFileOp, { ...scope, path: 'data.bin' })).body).toEqual({ kind: 'binary' });
  expect((await t.call(readWorkspaceFileOp, { ...scope, path: 'big.txt' })).body).toEqual({
    kind: 'large',
    size: ATTACHMENT_BYTES_MAX + 1,
  });
  for (const path of [
    '.git/config',
    'nested/.git/config',
    '../README.md',
    join(root, 'README.md'),
    'ignored.txt',
    'out/synthetic-outside.txt',
  ]) {
    expect((await t.call(readWorkspaceFileOp, { ...scope, path })).body).toMatchObject({
      error: { code: ErrorCode.AttachmentSourceInvalid },
    });
  }
  expect((await t.call(listWorkspaceFilesOp, { ...scope, path: 'out' })).body).toMatchObject({
    error: { code: ErrorCode.AttachmentSourceInvalid },
  });
});

it('真实 Git 脏工作区显示分层差异、重命名与未跟踪文件，原改动不标为模型所写', async () => {
  const { repo, project } = await addProject(t, {
    files: { '源 码.ts': 'old\n', 'remove.txt': 'remove\n', 'old.txt': 'name\n' },
  });
  await writeFile(join(repo.path, '源 码.ts'), 'index\n');
  await repo.git('add', '源 码.ts');
  const { scope } = await open(project.id);
  await writeFile(join(repo.path, '源 码.ts'), 'local\n');
  await repo.git('mv', 'old.txt', '新文件.txt');
  await rm(join(repo.path, 'remove.txt'));
  await mkdir(join(repo.path, '新增'));
  await writeFile(join(repo.path, '新增', '新 名称.ts'), 'new\n');
  const changes = (await t.call(getWorkspaceChangesOp, scope)).body;
  expect(changes.branch).toBe('main');
  expect(changes.files).toHaveLength(4);
  expect(changes.files).toEqual(
    expect.arrayContaining([
      { code: 'MM', path: '源 码.ts', original: true, additions: 2, deletions: 2 },
      { code: '.D', path: 'remove.txt', original: false, additions: 0, deletions: 1 },
      { code: 'R.', path: '新文件.txt', oldPath: 'old.txt', original: false, additions: 0, deletions: 0 },
      { code: '??', path: '新增/新 名称.ts', original: false, additions: 1, deletions: 0 },
    ]),
  );
  for (const [path, side, content] of [
    ['源 码.ts', 'staged', '-old\n+index'],
    ['源 码.ts', 'unstaged', '-index\n+local'],
    ['remove.txt', 'unstaged', '-remove'],
    ['新增/新 名称.ts', 'unstaged', '+new'],
    ['新文件.txt', 'staged', 'rename from old.txt'],
  ] as const)
    expect((await t.call(getWorkspaceDiffOp, { ...scope, path, side })).body).toMatchObject({
      diff: expect.stringContaining(content),
    });
  expect((await t.call(getAssistantTurnDiffOp, { id: scope.id })).body).toEqual({ turnId: null, files: [] });
});

it('真实合并冲突显示冲突标记且不改变索引', async () => {
  const { repo, project } = await addProject(t, { files: { '冲突.txt': 'base\n' } });
  const { scope } = await open(project.id);
  await repo.git('checkout', '-b', 'incoming');
  await writeFile(join(repo.path, '冲突.txt'), 'theirs\n');
  await repo.git('commit', '-am', 'incoming');
  await repo.git('checkout', 'main');
  await writeFile(join(repo.path, '冲突.txt'), 'ours\n');
  await repo.git('commit', '-am', 'ours');
  await expect(repo.git('merge', 'incoming')).rejects.toMatchObject({ code: ErrorCode.GitCommandFailed });
  const before = await repo.git('ls-files', '--unmerged');
  expect((await t.call(getWorkspaceChangesOp, scope)).body.files).toEqual([
    { code: 'UU', path: '冲突.txt', original: false },
  ]);
  const result = await t.call(getWorkspaceDiffOp, { ...scope, path: '冲突.txt', side: 'conflict' });
  expect(result.body).toMatchObject({ diff: expect.stringContaining('<<<<<<< HEAD') });
  expect(await repo.git('ls-files', '--unmerged')).toBe(before);
});

it('按当前会话读取待办的真实进度，手动压缩保留消息序号和工作区，未报告时没有实测占用', async () => {
  const { project } = await addProject(t);
  await t.call(updateSettingsOp, { 'ai.defaultModel': 'opencode/fake-model-2' });
  const {
    scope: { id },
  } = await open(project.id);
  const other = await open(project.id, 'isolated');
  expect((await t.call(getAssistantTodosOp, { id })).body).toEqual({ items: [] });
  const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
  expect(
    (await t.call(sendAssistantMessageOp, { id, text: '原始事实 7182', context: { page: 'home', params: {} } })).status,
  ).toBe(200);
  await idle;
  const session = t.fake.prompts.at(-1)?.sessionId;
  if (!session) throw new Error('Expected an active session');
  for (const status of ['pending', 'in_progress', 'completed']) {
    const item = { content: '核对原始消息', status, priority: 'high' };
    t.fake.setTodos(session, [item]);
    expect((await t.call(getAssistantTodosOp, { id })).body).toEqual({ items: [item] });
    expect((await t.call(getAssistantTodosOp, { id: other.scope.id })).body).toEqual({ items: [] });
  }
  const before = t.app.services.assistant.transcript(id, 0).entries;
  expect((await t.call(getAssistantContextOp, { id })).body.measuredInput).toBeNull();
  t.fake.enqueue(script().text('保留事实 7182'), { title: 'Context summary' });
  expect((await t.call(compactAssistantOp, { id })).status).toBe(204);
  expect(t.app.services.assistant.transcript(id, 0).entries).toEqual(expect.arrayContaining(before));
  expect(t.app.services.assistant.contextSource(id).sessionId).toBe(session);
});

it('普通对话只读所选项目，不能借项目参数跨项目或绕过开发工作区', async () => {
  const path = 'src/说明.md';
  const { project } = await addProject(t, { files: { [path]: '项目说明' } });
  const { id } = (await t.call(createConversationOp, { projectId: project.id })).body;
  const scope = { id, projectId: project.id };
  expect((await t.call(listWorkspaceFilesOp, { ...scope, mode: 'paths' })).body.items).toContainEqual({
    path,
    directory: false,
  });
  expect((await t.call(readWorkspaceFileOp, { ...scope, path })).body).toMatchObject({
    kind: 'text',
    content: '项目说明',
  });
  for (const target of ['../README.md', '.git/config']) {
    expect((await t.call(readWorkspaceFileOp, { ...scope, path: target })).status).toBeGreaterThanOrEqual(400);
  }
  const plain = (await t.call(createConversationOp, {})).body;
  const dev = await open(project.id);
  for (const invalid of [
    { id: plain.id },
    { id: dev.scope.id },
    { projectId: 'another' },
    { workspaceId: dev.scope.workspaceId },
  ]) {
    expect((await t.call(listWorkspaceFilesOp, { ...scope, ...invalid })).status).toBeGreaterThanOrEqual(400);
    expect((await t.call(readWorkspaceFileOp, { ...scope, ...invalid, path })).status).toBeGreaterThanOrEqual(400);
    expect((await t.call(getWorkspaceChangesOp, { ...scope, ...invalid })).status).toBeGreaterThanOrEqual(400);
    expect(
      (await t.call(getWorkspaceDiffOp, { ...scope, ...invalid, path, side: 'unstaged' })).status,
    ).toBeGreaterThanOrEqual(400);
  }
});

it('普通项目对话可只读查看项目改动、差异与行数统计，二进制文件省略行数，跨项目请求被拒绝', async () => {
  const { repo, project } = await addProject(t, {
    files: { 'src/功能.ts': 'a\nb\nc\n', 'src/staged.ts': 'one\n' },
  });
  await writeFile(join(repo.path, 'src/staged.ts'), 'one\ntwo\nthree\n');
  await repo.git('add', 'src/staged.ts');
  await writeFile(join(repo.path, 'src/功能.ts'), 'a\nchanged\n');
  await writeFile(join(repo.path, '新增说明.md'), 'line 1\nline 2');
  await writeFile(join(repo.path, 'image.bin'), Buffer.from([1, 0, 2, 3]));
  const { id } = (await t.call(createConversationOp, { projectId: project.id })).body;
  const scope = { id, projectId: project.id };
  const changes = (await t.call(getWorkspaceChangesOp, scope)).body;
  expect(changes.files).toEqual(
    expect.arrayContaining([
      { code: 'M.', path: 'src/staged.ts', original: false, additions: 2, deletions: 0 },
      { code: '.M', path: 'src/功能.ts', original: false, additions: 1, deletions: 2 },
      { code: '??', path: '新增说明.md', original: false, additions: 2, deletions: 0 },
      { code: '??', path: 'image.bin', original: false },
    ]),
  );
  expect((await t.call(getWorkspaceDiffOp, { ...scope, path: 'src/staged.ts', side: 'staged' })).body).toMatchObject({
    diff: expect.stringContaining('+two\n+three'),
  });
  expect((await t.call(getWorkspaceDiffOp, { ...scope, path: 'src/功能.ts', side: 'unstaged' })).body).toMatchObject({
    diff: expect.stringContaining('-b\n-c\n+changed'),
  });
  expect((await t.call(getWorkspaceDiffOp, { ...scope, path: '新增说明.md', side: 'unstaged' })).body).toMatchObject({
    diff: expect.stringContaining('+line 1\n+line 2'),
  });
  const { project: otherProject } = await addProject(t, { files: { 'other.ts': 'other\n' } });
  expect((await t.call(getWorkspaceChangesOp, { id, projectId: otherProject.id })).status).toBeGreaterThanOrEqual(400);
  expect(
    (await t.call(getWorkspaceDiffOp, { id, projectId: otherProject.id, path: 'other.ts', side: 'unstaged' })).status,
  ).toBeGreaterThanOrEqual(400);
});

it('无项目时仅预览本对话目录内的文件，不跨对话跟随链接', async () => {
  const { id } = (await t.call(createConversationOp, {})).body;
  const other = (await t.call(createConversationOp, {})).body;
  const folder = t.app.services.assistant.filesDir(id);
  const second = t.app.services.assistant.filesDir(other.id);
  await mkdir(join(folder, '报告'), { recursive: true });
  await mkdir(second, { recursive: true });
  await writeFile(join(folder, '报告', '一.md'), '# 已完成');
  await writeFile(join(second, '二.md'), '其他内容');
  await symlink(second, join(folder, '外部'), 'junction');
  const preview = (path: string) => t.call(readWorkspaceFileOp, { id, source: 'conversation', path });
  expect((await preview('报告/一.md')).body).toMatchObject({ kind: 'text', content: '# 已完成' });
  for (const path of ['外部/二.md', join(second, '二.md'), '不存在.md']) {
    expect((await preview(path)).body).toMatchObject({ error: { code: ErrorCode.ValidationFailed } });
  }
});

it('轻量工作区引用与上传附件独立计数，12 处引用可与 2 份上传附件同发', async () => {
  const files = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`src/f${i}.ts`, `export const n = ${i};\n`]));
  const { project } = await addProject(t, { files });
  const { scope } = await open(project.id);
  const refs = await Promise.all(
    Object.keys(files).map(async (path) => {
      const preview = (await t.call(readWorkspaceFileOp, { ...scope, path })).body;
      if (preview.kind !== 'text') throw new Error('Expected text');
      return { workspaceId: scope.workspaceId, path, version: preview.version, lines: { from: 1, to: 1 } };
    }),
  );
  const upload = async (name: string) => {
    const res = await t.request({
      method: 'POST',
      url: '/attachments',
      headers: { 'x-attachment-name': encodeURIComponent(name), 'content-type': 'text/plain' },
      payload: `body of ${name}`,
    });
    expect(res.statusCode).toBe(201);
    return (JSON.parse(res.body) as { id: string }).id;
  };
  const uploads = [await upload('a.txt'), await upload('b.txt')];
  const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === scope.id && !c.busy);
  const sent = await t.call(sendAssistantMessageOp, {
    id: scope.id,
    text: '批量分析',
    context: { page: 'home' as const, params: {} },
    attachmentIds: uploads,
    workspaceFiles: refs,
  });
  expect(sent.status).toBe(200);
  await idle;
  expect((await t.call(listAssistantAttachmentsOp, { id: scope.id })).body.items).toHaveLength(
    uploads.length + refs.length,
  );
  const tooManyUploads = await Promise.all(
    Array.from({ length: ATTACHMENTS_PER_INPUT_MAX + 1 }, (_, i) => upload(`u${i}.txt`)),
  );
  expect(
    (
      await t.call(sendAssistantMessageOp, {
        id: scope.id,
        text: '超限上传',
        context: { page: 'home' as const, params: {} },
        attachmentIds: tooManyUploads,
      })
    ).status,
  ).toBe(400);
  const firstRef = refs[0];
  if (!firstRef) throw new Error('Expected at least one ref');
  const tooManyRefs = Array.from({ length: 31 }, (_, i) => ({ ...firstRef, path: `src/f${i % 12}.ts` }));
  expect(
    (
      await t.call(sendAssistantMessageOp, {
        id: scope.id,
        text: '超限引用',
        context: { page: 'home' as const, params: {} },
        workspaceFiles: tooManyRefs,
      })
    ).status,
  ).toBe(400);
});
