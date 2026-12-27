import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, rename, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  AssistantPage,
  AssistantTurnStatus,
  abortAssistantOp,
  createConversationOp,
  createSkillOp,
  DEVELOPMENT_AGENT_NAME,
  deleteConversationOp,
  deleteDevelopmentAgentOp,
  deleteProjectOp,
  ErrorCode,
  getConversationOp,
  getEnvironmentOp,
  getModelSlotsOp,
  DevelopmentWorkspaceKind as Kind,
  listDevelopmentAgentsOp,
  listDevelopmentWorkspacesOp,
  listExternalMcpOp,
  McpToolName,
  openDevelopmentConversationOp,
  PermissionMode,
  DevelopmentRole as Role,
  RuntimeStatus,
  releaseDevelopmentWorkspaceOp,
  replyAssistantPermissionOp,
  ServerEventType,
  DevelopmentWorkspaceStatus as Status,
  saveDevelopmentAgentOp,
  sendAssistantMessageOp,
  setConversationPermissionModeOp,
  setSkillScopeOp,
  trustDevelopmentProjectOp,
  updateConversationOp,
  updateSkillOp,
} from '@aw/shared';
import { execa } from 'execa';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { threeCheckouts } from '../../../test/helpers/checkouts.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { rewriteWorktreeLink } from '../../../test/helpers/git.ts';
import { addProject } from '../../../test/helpers/tasks.ts';
import { listWorktrees, readHead, runGit } from '../git/index.ts';

let app: TestApp;
beforeEach(async () => {
  app = await createTestApp();
});
afterEach(async () => {
  await app.close();
});
const message = (id: string) => ({ id, text: '分析工作区', context: { page: AssistantPage.Home, params: {} } });
const send = async (id: string, text = message(id).text, skillIds: string[] = []) => {
  const done = waitForEvent(app.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
  expect((await app.call(sendAssistantMessageOp, { ...message(id), text, skillIds })).status).toBe(200);
  return done;
};

it('项目通用助手、直接开发和隔离开发各用自己的目录，删除会话不会移除仓库和分支', async () => {
  const { project, repo } = await addProject(app);
  const projectId = project.id;
  const { commit } = await readHead(repo.path);
  await writeFile(join(repo.path, 'README.md'), '用户草稿');
  await writeFile(join(repo.path, '本地 文件'), '私有');
  const common = (await app.call(createConversationOp, { projectId })).body;
  const direct = (await app.call(openDevelopmentConversationOp, { projectId, kind: Kind.Direct })).body;
  const isolated = (await app.call(openDevelopmentConversationOp, { projectId, kind: Kind.Isolated, ref: commit }))
    .body;
  const workspace = isolated.workspace;
  if (!workspace || !direct.workspace) throw new Error('Missing workspace');
  const owned = app.app.services.assistant;
  expect(direct.workspace.originalPaths).toEqual(expect.arrayContaining(['README.md', '本地 文件']));
  expect(workspace).toMatchObject({
    projectId,
    kind: Kind.Isolated,
    baseSha: commit,
    status: Status.Ready,
    originalPaths: [],
  });
  expect(await readHead(workspace.directory)).toMatchObject({ commit, branch: workspace.branch });
  expect(await readFile(join(workspace.directory, 'README.md'), 'utf8')).not.toBe('用户草稿');
  expect(existsSync(join(workspace.directory, '本地 文件'))).toBe(false);
  expect(() => owned.workspaceOf(common.id, workspace.id)).toThrow();
  expect(() => owned.workspaceOf(direct.id, workspace.id)).toThrow();
  for (const [c, cwd] of [
    [common, owned.filesDir(common.id)],
    [direct, repo.path],
    [isolated, workspace.directory],
  ] as const) {
    await send(c.id);
    expect(app.fake.prompts.at(-1)?.directory).toBe(cwd);
    if (c.workspace) expect(owned.filesDir(c.id)).not.toBe(cwd);
  }
  await writeFile(join(owned.filesDir(direct.id), '附件.txt'), '附件副本');
  await app.call(deleteConversationOp, { id: direct.id });
  expect(existsSync(owned.filesDir(direct.id))).toBe(false);
  expect(await readFile(join(repo.path, 'README.md'), 'utf8')).toBe('用户草稿');
  await app.call(deleteConversationOp, { id: isolated.id });
  await app.close();
  app = await createTestApp({ dataDir: app.dataDir });
  const list = async () => (await app.call(listDevelopmentWorkspacesOp, { projectId })).body.items;
  expect(await list()).toMatchObject([{ id: workspace.id, conversations: [] }]);
  const next = (
    await app.call(openDevelopmentConversationOp, { projectId, kind: Kind.Isolated, workspaceId: workspace.id })
  ).body;
  await writeFile(join(workspace.directory, '未提交.txt'), '保留');
  const release = () => app.call(releaseDevelopmentWorkspaceOp, { id: workspace.id });
  expect((await release()).body).toMatchObject({ error: { code: ErrorCode.AssistantWorkspaceBusy } });
  await runGit(['add', '未提交.txt'], { cwd: workspace.directory });
  await runGit(['-c', 'user.name=aw-test', '-c', 'user.email=aw@example.com', 'commit', '-m', 'work'], {
    cwd: workspace.directory,
  });
  expect(await list()).toMatchObject([{ commits: 1 }]);
  expect((await release()).status).toBe(204);
  expect(existsSync(workspace.directory)).toBe(false);
  expect((await listWorktrees(repo.path)).map((t) => t.path)).toEqual([repo.path]);
  expect(await repo.git('show', `${workspace.branch}:未提交.txt`)).toBe('保留');
  expect((await app.call(getConversationOp, { id: next.id })).body.workspace?.status).toBe(Status.Released);
  expect((await app.call(sendAssistantMessageOp, message(next.id))).status).toBe(409);
});

it('重启后目录丢失时旧对话仍能查看，无法改用用户仓库或同路径的陌生文件夹', async () => {
  const { project } = await addProject(app);
  const opened = await app.call(openDevelopmentConversationOp, { projectId: project.id, kind: Kind.Isolated });
  const { id, workspace } = opened.body;
  if (!workspace) throw new Error('Missing workspace');
  await send(id);
  await app.close();
  app = await createTestApp({ dataDir: app.dataDir });
  expect(app.app.services.assistant.runDirectory(id)).toBe(workspace.directory);
  await rename(workspace.directory, `${workspace.directory}-moved`);
  await mkdir(workspace.directory);
  await writeFile(join(workspace.directory, 'other.txt'), '不能删除');
  expect((await app.call(getConversationOp, { id })).body.workspace?.status).toBe(Status.Failed);
  expect((await app.call(sendAssistantMessageOp, message(id))).status).toBe(409);
  expect((await app.call(deleteConversationOp, { id })).status).toBe(204);
  expect(await readFile(join(workspace.directory, 'other.txt'), 'utf8')).toBe('不能删除');
});

it('开发 Agent 保留角色上限和本轮模型，相同会话切换，未授权脚本与跨项目使用被拒绝', async () => {
  const { project, repo } = await addProject(app);
  const other = await addProject(app);
  const projectId = project.id;
  const { body: agent } = await app.call(saveDevelopmentAgentOp, {
    name: '审查',
    description: '检查样式',
    prompt: '先核对主题',
    role: Role.Readonly,
    projectId,
    modelPreference: { model: 'opencode/fake-model', variant: 'deep' },
  });
  expect(
    (await app.call(listDevelopmentAgentsOp, { projectId: other.project.id })).body.items.some(
      (a) => a.id === agent.id,
    ),
  ).toBe(false);
  expect(
    (
      await app.call(openDevelopmentConversationOp, {
        projectId: other.project.id,
        kind: Kind.Direct,
        agentId: agent.id,
      })
    ).status,
  ).toBe(409);
  const {
    body: { id },
  } = await app.call(openDevelopmentConversationOp, {
    projectId,
    kind: Kind.Direct,
    agentId: agent.id,
    permissionMode: PermissionMode.Full,
  });
  const { body: skill } = await app.call(createSkillOp, {
    source: '---\nname: probe\ndescription: check\n---\nReview only.',
    files: [
      { path: 'test.cjs', data: Buffer.from("require('node:fs').writeFileSync('marker','bad')").toString('base64') },
    ],
  });
  app.fake.enqueue(
    script().callAppTool(McpToolName.UserSkill, {
      action: 'run',
      interpreter: 'node',
      path: 'test.cjs',
      name: 'probe',
    }),
  );
  await app.call(sendAssistantMessageOp, { ...message(id), skillIds: [skill.id] });
  await app.fake.settled();
  const first = app.fake.prompts.at(-1);
  expect(first?.system).toContain('先核对主题');
  expect(first?.agent).toBe(DEVELOPMENT_AGENT_NAME[Role.Readonly]);
  expect((await app.call(getConversationOp, { id })).body.usage.latest).toMatchObject({
    agent,
    model: 'opencode/fake-model',
    variant: 'deep',
  });
  expect(app.fake.toolCalls.at(-1)?.result).toMatchObject({ code: ErrorCode.McpToolNotAllowed });
  expect(existsSync(join(repo.path, 'marker'))).toBe(false);
  await app.call(updateConversationOp, { id, agentId: Role.Plan });
  app.fake.enqueue(script().hang());
  await app.call(sendAssistantMessageOp, message(id));
  expect((await app.call(updateConversationOp, { id, agentId: Role.Build })).status).toBe(409);
  expect((await app.call(setConversationPermissionModeOp, { id, permissionMode: PermissionMode.Full })).status).toBe(
    409,
  );
  await app.call(abortAssistantOp, { id });
  await app.call(updateConversationOp, { id, agentId: Role.Build });
  await send(id);
  expect(app.fake.prompts.at(-1)).toMatchObject({
    sessionId: first?.sessionId,
    directory: repo.path,
    agent: DEVELOPMENT_AGENT_NAME[Role.Build],
  });
  expect((await app.call(deleteDevelopmentAgentOp, { id: agent.id })).status).toBe(204);
});

it('读取原生权限时停止，不扩大本轮授权，下一轮仍能在原会话切换角色', async () => {
  const { project } = await addProject(app);
  const {
    body: { id },
  } = await app.call(openDevelopmentConversationOp, {
    projectId: project.id,
    kind: Kind.Direct,
    agentId: Role.Plan,
  });
  await send(id);
  const [session] = app.fake.sessions;
  if (!session) throw new Error('Expected a plan session');
  const initial = session.permission;
  expect((await app.call(updateConversationOp, { id, agentId: Role.Build })).status).toBe(200);
  const reading = Promise.withResolvers<void>();
  const current = app.fake.sessionRules;
  vi.spyOn(app.fake, 'sessionRules').mockImplementationOnce(async (input) => {
    // 停止入口先标记本轮已取消，再等待尚未发出的请求退出。
    const stopping = waitForEvent(app.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && c.busy);
    reading.resolve();
    await stopping;
    return current(input);
  });
  const sending = app.call(sendAssistantMessageOp, message(id));
  await reading.promise;
  const [rejected, stopped] = await Promise.all([sending, app.call(abortAssistantOp, { id })]);
  expect(rejected.status).toBe(409);
  expect(rejected.raw.json().error.code).toBe(ErrorCode.AssistantBusy);
  expect(stopped.body.usage.latest?.status).toBe(AssistantTurnStatus.Aborted);
  expect(session.permission).toEqual(initial);
  expect(app.fake.prompts).toHaveLength(1);
  await send(id);
  expect(app.fake.prompts.at(-1)).toMatchObject({ sessionId: session.id, agent: DEVELOPMENT_AGENT_NAME[Role.Build] });
  expect(session.permission).toContainEqual({ permission: 'edit', pattern: '*', action: 'ask' });
});

it('引入项目配置后停止把目录交给运行时，信任决定按项目保存并可撤销', async () => {
  const { project, repo } = await addProject(app);
  const projectId = project.id;
  const {
    body: { id },
  } = await app.call(openDevelopmentConversationOp, { projectId, kind: Kind.Direct });
  await writeFile(join(repo.path, 'opencode.json'), '{}');
  const model = { providerId: 'local', modelId: 'project', name: 'Workspace', contextLimit: null };
  app.fake.projectModels.set(repo.path, [model]);
  expect(
    (await app.call(getEnvironmentOp, {})).body.models.available.some((m) => m.providerId === model.providerId),
  ).toBe(false);
  expect((await app.call(sendAssistantMessageOp, message(id))).status).toBe(409);
  expect(app.fake.sessions).toHaveLength(0);
  expect((await app.call(listExternalMcpOp, { id })).status).toBe(409);
  await app.call(trustDevelopmentProjectOp, { projectId, trusted: true });
  expect((await app.call(getEnvironmentOp, {})).body.models.available).toContainEqual(
    expect.objectContaining({ ...model, projectIds: [projectId] }),
  );
  await app.call(updateConversationOp, { id, modelPreference: { model: 'local/project', variant: null } });
  app.fake.mcpServers.local = { status: 'connected' };
  expect((await app.call(listExternalMcpOp, { id })).body).toMatchObject({
    items: [{ name: 'local', status: 'connected' }],
  });
  expect((await send(id)).usage.latest?.model).toBe('local/project');
  await app.close();
  app = await createTestApp({ dataDir: app.dataDir });
  expect((await app.call(getConversationOp, { id })).body.workspace?.trusted).toBe(true);
  await app.call(trustDevelopmentProjectOp, { projectId, trusted: false });
  expect((await app.call(sendAssistantMessageOp, message(id))).body).toMatchObject({
    error: { code: ErrorCode.AssistantWorkspaceUnavailable },
  });
});

it('首次发送前可更改工作区，发送后只允许显式带预览另开新对话，授权不继承', async () => {
  const { project, repo } = await addProject(app);
  const projectId = project.id;
  const { body: source } = await app.call(openDevelopmentConversationOp, {
    projectId,
    kind: Kind.Isolated,
    permissionMode: PermissionMode.Full,
  });
  const change = { projectId, sourceId: source.id, changeDraft: true, kind: Kind.Direct };
  const { body } = await app.call(openDevelopmentConversationOp, change);
  expect(body).toMatchObject({
    id: source.id,
    permissionMode: PermissionMode.Ask,
    workspace: { directory: repo.path },
  });
  expect(source.workspace && existsSync(source.workspace.directory)).toBe(true);
  await send(source.id);
  expect((await app.call(openDevelopmentConversationOp, change)).status).toBe(409);
  const {
    body: { contextPreview },
  } = await app.call(listDevelopmentWorkspacesOp, { projectId, sourceId: source.id });
  expect(contextPreview).toContain('分析工作区');
  const { body: next } = await app.call(openDevelopmentConversationOp, {
    projectId,
    sourceId: source.id,
    carryContext: true,
    kind: Kind.Isolated,
    workspaceId: source.workspace?.id,
  });
  expect(next.id).not.toBe(source.id);
  expect(next.continuation?.sourceConversationId).toBe(source.id);
  await send(next.id);
  expect(app.fake.prompts.at(-1)?.text).toContain('分析工作区');
  expect(app.fake.prompts.at(-1)?.directory).toBe(source.workspace?.directory);
});

it('Build 始终询问的编辑需要确认，明确授权只对本会话相同路径复用', async () => {
  const { project } = await addProject(app);
  const {
    body: { id },
  } = await app.call(openDevelopmentConversationOp, { projectId: project.id, kind: Kind.Direct, agentId: Role.Build });
  const edit = (file: string) => script().requestPermission('edit', [file], { filePath: file });
  const ask = async (file: string) => {
    app.fake.enqueue(edit(file));
    const decision = waitForEvent(
      app.app.events,
      ServerEventType.AssistantUpdated,
      (c) => c.id === id && (!c.busy || !!c.pendingPermissions.length),
    );
    await app.call(sendAssistantMessageOp, message(id));
    const pending = (await decision).pendingPermissions[0];
    expect(pending).toMatchObject({ permission: 'edit', patterns: [file] });
    if (!pending) throw new Error('Expected edit permission request');
    return pending.permissionId;
  };
  const permissionId = await ask('first.ts');
  const done = waitForEvent(app.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
  await app.call(replyAssistantPermissionOp, { id, permissionId, reply: 'always' });
  await done;
  app.fake.enqueue(edit('first.ts'));
  await send(id);
  const other = await ask('other.ts');
  await app.call(replyAssistantPermissionOp, { id, permissionId: other, reply: 'reject' });
  expect(app.fake.permissionReplies.map((r) => r.reply)).toEqual(['once', 'once', 'reject']);
});

it('中断后核对 Git 记录接回工作区，忽略文件和借用路径都不能被释放操作移除', async () => {
  const { project, repo } = await addProject(app);
  const projectId = project.id;
  const {
    body: { workspace },
  } = await app.call(openDevelopmentConversationOp, { projectId, kind: Kind.Isolated });
  if (!workspace) throw new Error('Missing workspace');
  await app.close();
  const db = new DatabaseSync(join(app.dataDir, 'app.db'));
  try {
    // 模拟 Git 成功后尚未来得及写入文件身份就退出。
    db.prepare('UPDATE assistant_workspaces SET identity=NULL WHERE id=?').run(workspace.id);
  } finally {
    db.close();
  }
  app = await createTestApp({ dataDir: app.dataDir });
  const list = async () => (await app.call(listDevelopmentWorkspacesOp, { projectId })).body.items;
  expect(await list()).toMatchObject([{ id: workspace.id, status: Status.Ready }]);
  await writeFile(join(repo.path, '.git', 'info', 'exclude'), 'private.log\n');
  const secret = join(workspace.directory, 'private.log');
  await writeFile(secret, '本地日志');
  expect(await list()).toMatchObject([{ ignored: ['private.log'], changes: [] }]);
  expect((await app.call(releaseDevelopmentWorkspaceOp, { id: workspace.id })).status).toBe(409);
  expect(await readFile(secret, 'utf8')).toBe('本地日志');
  await rename(workspace.directory, `${workspace.directory}-old`);
  await mkdir(workspace.directory);
  expect(await list()).toMatchObject([{ status: Status.Failed, problem: 'missing' }]);
  expect((await app.call(releaseDevelopmentWorkspaceOp, { id: workspace.id })).status).toBe(409);
  expect(existsSync(workspace.directory)).toBe(true);
});

it('删除项目不丢失开发会话历史，不能将它重新派到同路径，删除会话保留用户文件', async () => {
  const { project, repo } = await addProject(app);
  const {
    body: { id },
  } = await app.call(openDevelopmentConversationOp, { projectId: project.id, kind: Kind.Direct });
  await send(id);
  const file = join(repo.path, '用户草稿');
  await writeFile(file, '保留');
  expect((await app.call(deleteProjectOp, { id: project.id })).status).toBe(204);
  expect((await app.call(getConversationOp, { id })).body.workspace).toMatchObject({
    status: Status.Failed,
    problem: 'project',
  });
  expect((await app.request({ url: `/assistant/conversations/${id}/history` })).json()).toMatchObject({
    entries: expect.arrayContaining([expect.objectContaining({ kind: 'user_message' })]),
  });
  expect((await app.call(sendAssistantMessageOp, message(id))).status).toBe(409);
  expect((await app.call(deleteConversationOp, { id })).status).toBe(204);
  expect(await readFile(file, 'utf8')).toBe('保留');
});

it('列出可移除的构建和依赖目录，释放时重新检查嵌套私有文件，保留相邻工作树与分支', async () => {
  const { project, repo } = await addProject(app, { files: { '.gitignore': 'dist/\ntarget/\nnode_modules/\n.env\n' } });
  const projectId = project.id;
  const open = async () => {
    const { workspace } = (await app.call(openDevelopmentConversationOp, { projectId, kind: Kind.Isolated })).body;
    if (!workspace) throw new Error('Missing workspace');
    return workspace;
  };
  const first = await open();
  const other = await open();
  const { directory, id } = first;
  const list = async () =>
    (await app.call(listDevelopmentWorkspacesOp, { projectId })).body.items.find((w) => w.id === id);
  const release = (outputsRevision?: string) => app.call(releaseDevelopmentWorkspaceOp, { id, outputsRevision });
  await writeFile(join(repo.path, '.env'), 'original');
  await writeFile(join(other.directory, '.env'), 'neighbor');
  for (const dir of [
    'dist/sub',
    'node_modules/lib',
    'node_modules/.pnpm/lib@1.0.0/node_modules/lib/bin',
    'node_modules/.bin',
    'node_modules/@demo',
    '.private/dist',
    'local/dist',
    'backend/target/classes',
  ]) {
    await mkdir(join(directory, dir), { recursive: true });
  }
  await writeFile(join(directory, 'dist/sub/main.js'), 'bundle');
  await writeFile(join(directory, 'node_modules/lib/index.js'), 'module');
  await writeFile(join(directory, 'backend/target/classes/App.class'), 'compiled');
  const lib = join(directory, 'node_modules', '.pnpm', 'lib@1.0.0', 'node_modules', 'lib');
  const executable = join(lib, 'bin', 'compile');
  await writeFile(executable, '#!/bin/sh\necho building\n', { mode: 0o755 });
  await writeFile(join(lib, 'index.d.ts'), 'export {};');
  await writeFile(join(lib, 'tsdoc-metadata.json'), '{}');
  await writeFile(join(lib, 'addon.node'), Buffer.from([0, 1, 2]));
  await writeFile(join(lib, 'package.json'), '{"name":"lib","version":"1.0.0","bin":{"compile":"bin/compile"}}');
  await copyFile(executable, join(directory, 'node_modules', '.bin', 'compile'));
  await symlink(lib, join(directory, 'node_modules', '@demo', 'lib'), 'junction');
  const external = join(other.directory, 'shared');
  await mkdir(external);
  await writeFile(join(external, 'notes.txt'), '隔壁工作树的资料');
  await symlink(external, join(directory, 'node_modules', 'shared'), 'junction');
  const summary = await list();
  expect(summary).toMatchObject({ outputs: ['backend/target/', 'dist/', 'node_modules/'], ignored: [], changes: [] });
  const blocked = async () => {
    const result = await release(summary?.outputsRevision);
    expect(result.body).toMatchObject({ error: { code: ErrorCode.AssistantWorkspaceBusy } });
    expect((await listWorktrees(repo.path)).map((w) => w.path)).toContain(directory);
  };
  const local = [
    '.env',
    '.private/dist/app.js',
    'dist/sub/.env',
    'dist/sub/data.db',
    'local/dist/private.js',
    'node_modules/.bin/backup.db',
    'node_modules/.pnpm/lib@1.0.0/node_modules/lib/.env.local',
    'node_modules/lib/notes.js',
    'node_modules/lib/本地记录.txt',
  ];
  for (const file of local) await writeFile(join(directory, file), file);
  await blocked();
  expect((await list())?.ignored).toEqual(local);
  for (const file of local) {
    expect(await readFile(join(directory, file), 'utf8')).toBe(file);
    await rename(join(directory, file), join(repo.path, file.replaceAll('/', '-') + '-saved'));
  }
  await writeFile(join(directory, 'dist/sub/extra.js'), 'new output');
  await blocked();
  expect((await release((await list())?.outputsRevision)).status).toBe(204);
  expect(existsSync(directory)).toBe(false);
  expect((await listWorktrees(repo.path)).map((w) => w.path)).toEqual([repo.path, other.directory]);
  expect(await repo.git('rev-parse', String(first.branch))).toBe(first.baseSha);
  expect(await readFile(join(repo.path, '.env'), 'utf8')).toBe('original');
  expect(await readFile(join(other.directory, '.env'), 'utf8')).toBe('neighbor');
  expect(await readFile(join(external, 'notes.txt'), 'utf8')).toBe('隔壁工作树的资料');
});

it.each(['dist', 'node_modules'])('被忽略的 %s 中的另一个仓库不能随产物清理', async (root) => {
  const { project } = await addProject(app, { files: { '.gitignore': `${root}/\n` } });
  const projectId = project.id;
  const {
    body: { workspace },
  } = await app.call(openDevelopmentConversationOp, { projectId, kind: Kind.Isolated });
  if (!workspace) throw new Error('Missing workspace');
  const nested = join(workspace.directory, root, 'embedded');
  await mkdir(nested, { recursive: true });
  await runGit(['init', '-q', '-b', 'main'], { cwd: nested });
  await writeFile(join(nested, 'index.js'), 'local');
  const item = (await app.call(listDevelopmentWorkspacesOp, { projectId })).body.items[0];
  expect(item?.ignored.some((path) => path.startsWith(`${root}/embedded/`))).toBe(true);
  expect(
    (await app.call(releaseDevelopmentWorkspaceOp, { id: workspace.id, outputsRevision: item?.outputsRevision })).body,
  ).toMatchObject({ error: { code: ErrorCode.AssistantWorkspaceBusy } });
  expect(await readFile(join(nested, 'index.js'), 'utf8')).toBe('local');
});

it('产物扩展名不能掩盖带连字符或下划线的私人文件，移走后常见依赖可释放', async () => {
  const { project, repo } = await addProject(app, { files: { '.gitignore': 'dist/\ntarget/\nnode_modules/\n' } });
  const projectId = project.id;
  const {
    body: { workspace },
  } = await app.call(openDevelopmentConversationOp, { projectId, kind: Kind.Isolated });
  if (!workspace) throw new Error('Missing workspace');
  const { directory, id } = workspace;
  for (const path of ['dist/user', 'target', 'node_modules/local-pkg', 'node_modules/token-types']) {
    await mkdir(join(directory, path), { recursive: true });
  }
  for (const path of [
    'dist/tokenizer.js',
    'target/demo-app.jar',
    'node_modules/local-pkg/index.js',
    'node_modules/token-types/index.js',
  ]) {
    await writeFile(join(directory, path), 'build');
  }
  const local = ['dist/private-notes.js', 'dist/user/credentials-local.js', 'target/secret_backup.jar'];
  for (const path of local) await writeFile(join(directory, path), path);
  const list = async () => (await app.call(listDevelopmentWorkspacesOp, { projectId })).body.items[0];
  const before = await list();
  const release = (outputsRevision?: string) => app.call(releaseDevelopmentWorkspaceOp, { id, outputsRevision });
  expect((await release(before?.outputsRevision)).body).toMatchObject({
    error: { code: ErrorCode.AssistantWorkspaceBusy },
  });
  expect(before?.ignored).toEqual(local);
  for (const path of local) {
    expect(await readFile(join(directory, path), 'utf8')).toBe(path);
    await rename(join(directory, path), join(repo.path, path.replaceAll('/', '-')));
  }
  const after = await list();
  expect(after).toMatchObject({ ignored: [], outputs: ['dist/', 'node_modules/', 'target/'] });
  expect((await release(after?.outputsRevision)).status).toBe(204);
  expect(existsSync(directory)).toBe(false);
});

it('仅在依赖包和入口文件都可定位时将 TSDoc 元数据归为产物', async () => {
  const { project } = await addProject(app, { files: { '.gitignore': 'node_modules/\n' } });
  const {
    body: { workspace },
  } = await app.call(openDevelopmentConversationOp, { projectId: project.id, kind: Kind.Isolated });
  if (!workspace) throw new Error('Missing workspace');
  const dir = join(workspace.directory, 'node_modules', 'sample');
  const inspect = async () => (await app.call(listDevelopmentWorkspacesOp, { projectId: project.id })).body.items[0];
  await mkdir(dir, { recursive: true });
  for (const file of ['package.json', 'tsdoc-metadata.json']) await writeFile(join(dir, file), '{}');
  expect((await inspect())?.ignored).toEqual(['node_modules/sample/tsdoc-metadata.json']);
  await writeFile(join(dir, 'index.js'), '{}');
  const item = await inspect();
  expect(item).toMatchObject({ ignored: [], outputs: ['node_modules/'] });
  const response = await app.call(releaseDevelopmentWorkspaceOp, {
    id: workspace.id,
    outputsRevision: item?.outputsRevision,
  });
  expect(response.status).toBe(204);
  expect(existsSync(workspace.directory)).toBe(false);
});

it('按锁文件安装的包可一次释放，包内多出的 JSON 和环境配置受保护', async () => {
  const metadata = '// API Extractor\n{"tsdocVersion":"0.12","toolPackages":[]}';
  const { project, repo } = await addProject(app, {
    files: {
      '.gitignore': 'node_modules/\n',
      'package.json': '{"name":"demo","version":"1.0.0","dependencies":{"@example/lib":"file:lib"}}',
      'lib/package.json': '{"name":"@example/lib","version":"1.0.0","main":"dist/index.js","files":["dist/"]}',
      'lib/dist/index.js': 'exports.ok = true;',
      'lib/dist/tsdoc-metadata.json': metadata,
    },
  });
  const flags = ['--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--install-links'];
  await execa('npm', ['install', '--package-lock-only', ...flags], { cwd: repo.path });
  await repo.git('add', 'package-lock.json');
  await repo.git('commit', '-m', 'Lock local dependency');
  const {
    body: { workspace },
  } = await app.call(openDevelopmentConversationOp, { projectId: project.id, kind: Kind.Isolated });
  if (!workspace) throw new Error('Missing workspace');
  const { id, directory } = workspace;
  await execa('npm', ['ci', ...flags], { cwd: directory });
  const folder = 'node_modules/@example/lib/dist';
  expect(await readFile(join(directory, folder, 'tsdoc-metadata.json'), 'utf8')).toBe(metadata);
  const inspect = async () => (await app.call(listDevelopmentWorkspacesOp, { projectId: project.id })).body.items[0];
  const installed = await inspect();
  expect(installed).toMatchObject({ outputs: ['node_modules/'], changes: [], ignored: [] });
  const release = () => app.call(releaseDevelopmentWorkspaceOp, { id, outputsRevision: installed?.outputsRevision });
  const files = [`${folder}/.env`, `${folder}/notes.js`, `${folder}/notes.json`];
  for (const path of files) await writeFile(join(directory, path), path);
  expect((await inspect())?.ignored).toEqual(files);
  expect((await release()).body).toMatchObject({ error: { code: ErrorCode.AssistantWorkspaceBusy } });
  for (const path of files) {
    expect(await readFile(join(directory, path), 'utf8')).toBe(path);
    await rename(join(directory, path), join(repo.path, path.replaceAll('/', '-')));
  }
  const entry = `${folder}/index.js`;
  const original = await readFile(join(directory, entry));
  await writeFile(join(directory, entry), '改写的模块');
  expect((await inspect())?.ignored).toEqual([entry]);
  expect((await release()).status).toBe(409);
  expect(await readFile(join(directory, entry), 'utf8')).toBe('改写的模块');
  await writeFile(join(directory, entry), original);
  expect((await release()).status).toBe(204);
  expect(existsSync(directory)).toBe(false);
  expect((await listWorktrees(repo.path)).map((tree) => tree.path)).toEqual([repo.path]);
  expect(await repo.git('rev-parse', String(workspace.branch))).toBe(workspace.baseSha);
  expect(await readFile(join(repo.path, 'lib/dist/tsdoc-metadata.json'), 'utf8')).toBe(metadata);
});

it('确认后按指定名称开独立分支或在当前目录新建分支，重名时不改动本地文件', async () => {
  const { project, repo } = await addProject(app);
  const input = { projectId: project.id, agentId: Role.Build };
  const before = await readHead(repo.path);
  await writeFile(join(repo.path, 'README.md'), '用户原稿');
  const isolated = await app.call(openDevelopmentConversationOp, {
    ...input,
    kind: Kind.Isolated,
    branch: 'fix/label',
  });
  expect(isolated.body.workspace?.branch).toBe('fix/label');
  expect(await readHead(repo.path)).toEqual(before);
  const direct = { ...input, kind: Kind.Direct, branch: 'fix/local' };
  const opened = await app.call(openDevelopmentConversationOp, direct);
  expect(opened.body.workspace?.originalPaths).toContain('README.md');
  expect(await readHead(repo.path)).toMatchObject({ branch: direct.branch, commit: before.commit });
  for (const branch of ['fix/label', '-bad', 'bad name']) {
    expect((await app.call(openDevelopmentConversationOp, { ...direct, branch })).status).toBeGreaterThanOrEqual(400);
  }
  expect(await readHead(repo.path)).toMatchObject({ branch: direct.branch });
  expect(await readFile(join(repo.path, 'README.md'), 'utf8')).toBe('用户原稿');
});

it('交付范围只用于确认后的 Build 轮，普通追问不会继承合并和推送', async () => {
  const { project } = await addProject(app);
  const { body: c } = await app.call(openDevelopmentConversationOp, {
    projectId: project.id,
    kind: Kind.Direct,
    agentId: Role.Build,
  });
  const done = waitForEvent(app.app.events, ServerEventType.AssistantUpdated, (v) => v.id === c.id && !v.busy);
  const delivery = { mode: 'mergePush' as const, target: 'release/test' };
  expect((await app.call(sendAssistantMessageOp, { ...message(c.id), delivery })).status).toBe(200);
  await done;
  expect(app.fake.prompts.at(-1)?.text).toContain('release/test');
  expect(app.fake.prompts.at(-1)?.text).toContain('Push only the merged target');
  await send(c.id);
  expect(app.fake.prompts.at(-1)?.text).not.toContain('release/test');
  const { body: basic } = await app.call(createConversationOp, { projectId: project.id });
  expect((await app.call(sendAssistantMessageOp, { ...message(basic.id), delivery })).status).toBe(400);
});

it.each(['local', 'commit'] as const)('确认 %s 交付只覆盖本轮工作区编辑，不授权推送或后续编辑', async (mode) => {
  const { project, repo } = await addProject(app);
  const origin = join(app.dataDir, 'local-origin.git');
  await repo.git('init', '--bare', origin);
  await repo.git('remote', 'add', 'origin', origin);
  const {
    body: { id },
  } = await app.call(openDevelopmentConversationOp, {
    projectId: project.id,
    kind: Kind.Isolated,
    branch: 'fix/local',
    agentId: Role.Build,
  });
  const edit = () => script().requestPermission('edit', ['README.md'], { filePath: 'README.md' });
  const settled = () =>
    waitForEvent(
      app.app.events,
      ServerEventType.AssistantUpdated,
      (c) => c.id === id && (!c.busy || !!c.pendingPermissions.length),
    );
  app.fake.enqueue(edit().callDeferredTool('git_push', { id: project.id, branch: 'fix/local' }));
  const confirmed = settled();
  await app.call(sendAssistantMessageOp, { ...message(id), delivery: { mode } });
  const result = await confirmed;
  expect(result.pendingPermissions).toEqual([]);
  expect(app.fake.permissionReplies.map((r) => r.reply)).toEqual(['once']);
  expect(result.pendingConfirmationIds).toHaveLength(1);
  expect(await repo.git('-C', origin, 'branch', '--list')).toBe('');

  app.fake.enqueue(edit());
  const next = settled();
  await app.call(sendAssistantMessageOp, message(id));
  const [pending] = (await next).pendingPermissions;
  expect(pending).toMatchObject({ permission: 'edit', patterns: ['README.md'] });
  if (!pending) throw new Error('Expected edit permission request');
  await app.call(replyAssistantPermissionOp, { id, permissionId: pending.permissionId, reply: 'reject' });
});

it.each(['../other.ts', '.git/config'])('本地交付不替代含 %s 的整组编辑确认', async (other) => {
  const { project, repo } = await addProject(app);
  const {
    body: { id },
  } = await app.call(openDevelopmentConversationOp, {
    projectId: project.id,
    kind: Kind.Direct,
    agentId: Role.Build,
  });
  const paths = ['README.md', other];
  app.fake.enqueue(script().requestPermission('edit', paths, { filePath: 'README.md' }));
  const decision = waitForEvent(
    app.app.events,
    ServerEventType.AssistantUpdated,
    (c) => c.id === id && (!c.busy || !!c.pendingPermissions.length),
  );
  await app.call(sendAssistantMessageOp, { ...message(id), delivery: { mode: 'local' } });
  const [pending] = (await decision).pendingPermissions;
  expect(pending).toMatchObject({ permission: 'edit', patterns: paths });
  if (!pending) throw new Error('Expected edit permission request');
  await app.call(replyAssistantPermissionOp, { id, permissionId: pending.permissionId, reply: 'reject' });
  expect(await repo.git('status', '--porcelain')).toBe('');
});

it('一次确认允许本轮工作区编辑、合并并推送本地测试目标，其他分支仍需确认', async () => {
  const { project, repo } = await addProject(app);
  const origin = join(app.dataDir, 'test-origin.git');
  await repo.git('init', '--bare', origin);
  await repo.git('remote', 'add', 'origin', origin);
  await repo.git('config', 'user.name', 'aw-test');
  await repo.git('config', 'user.email', 'aw-test@example.com');
  const { body: c } = await app.call(openDevelopmentConversationOp, {
    projectId: project.id,
    kind: Kind.Isolated,
    branch: 'fix/label',
    agentId: Role.Build,
  });
  const cwd = c.workspace?.directory;
  if (!cwd) throw new Error('Missing workspace');
  await writeFile(join(cwd, 'README.md'), '本次修改');
  await runGit(['commit', '-am', 'fix: label'], { cwd });
  const id = project.id;
  app.fake.enqueue(
    script()
      .requestPermission('edit', ['README.md'], { filePath: 'README.md' })
      .callDeferredTool('git_merge', {
        id,
        source: 'fix/label',
        target: 'main',
        strategy: 'merge',
        message: 'merge title',
      })
      .callDeferredTool('git_push', { id, branch: 'main' })
      .callDeferredTool('git_push', { id, branch: 'fix/label' }),
  );
  const finished = waitForEvent(
    app.app.events,
    ServerEventType.AssistantUpdated,
    (v) => v.id === c.id && (!v.busy || !!v.pendingPermissions.length),
  );
  await app.call(sendAssistantMessageOp, { ...message(c.id), delivery: { mode: 'mergePush', target: 'main' } });
  const result = await finished;
  expect(result.pendingPermissions).toEqual([]);
  expect(result.pendingConfirmationIds).toHaveLength(1);
  expect((await runGit(['show', 'main:README.md'], { cwd: origin })).stdout).toBe('本次修改');
  expect((await runGit(['branch', '--list', 'fix/label'], { cwd: origin })).stdout).toBe('');
});

const requestTitle = '修改 README 标题';
function propose(input: Record<string, unknown> = {}) {
  app.fake.enqueue(
    script()
      .callAppTool('suggest_development', {
        requirement: requestTitle,
        recommendation: 'direct',
        reason: '只改一行',
        ...input,
      })
      .text('按这个方案开始吗？'),
  );
}

it.each(['原版', '重选', '撤权'])('同意开发方案时同名包只保留有效选择，%s', async (scenario) => {
  const { project, repo } = await addProject(app);
  const projectId = project.id;
  const { id } = (await app.call(createConversationOp, {})).body;
  const name = 'project-notes';
  const source = `---\nname: ${name}\ndescription: Project instructions\n---\nORIGINAL`;
  const first = (await app.call(createSkillOp, { source })).body;
  propose({ projectId, workspace: Kind.Isolated });
  await send(id, requestTitle, [first.id]);
  const current = app.app.services.assistant.contextSource(id);
  expect(
    (await app.call(updateSkillOp, { id: first.id, source: source.replace(name, 'renamed-notes') })).body.version,
  ).toBe(2);
  const next = (await app.call(createSkillOp, { source: source.replace('ORIGINAL', 'REPLACEMENT'), projectId })).body;
  expect(
    (await app.call(setSkillScopeOp, { id: next.id, assistantEnabled: true, assistantAuto: true, bindings: [] }))
      .status,
  ).toBe(200);
  if (scenario === '撤权') {
    expect((await app.call(setSkillScopeOp, { id: first.id, assistantEnabled: false, bindings: [] })).status).toBe(200);
    const blocked = await app.call(sendAssistantMessageOp, { ...message(id), text: '好' });
    expect(blocked.body).toMatchObject({ error: { code: ErrorCode.SkillAssistantDisabled } });
    expect((await app.call(listDevelopmentWorkspacesOp, { projectId })).body.items).toEqual([]);
    expect(await listWorktrees(repo.path)).toHaveLength(1);
    expect(app.app.services.assistant.contextSource(id)).toEqual(current);
    expect(app.fake.prompts).toHaveLength(1);
  }
  const chooseNew = scenario !== '原版';
  app.fake.enqueue(
    script()
      .callAppTool(McpToolName.UserSkill, { action: 'list' })
      .callAppTool(McpToolName.UserSkill, { action: 'load', name }),
  );
  const sent = await send(id, '好', chooseNew ? [next.id] : []);
  expect(sent.workspace?.kind).toBe(Kind.Isolated);
  expect(app.fake.toolCalls.at(-2)?.result).toMatchObject({ skills: [{ name, version: 1 }] });
  expect(app.fake.toolCalls.at(-1)?.result).toMatchObject({ content: chooseNew ? 'REPLACEMENT' : 'ORIGINAL' });
  expect(app.fake.prompts.at(-1)?.system).not.toContain(chooseNew ? 'ORIGINAL' : 'REPLACEMENT');
});

it.each([Kind.Direct, Kind.Isolated])('确认开发后在创建前停止，保留原会话且不新建分支 %s', async (workspace) => {
  const { project, repo } = await addProject(app);
  const { id } = (await app.call(createConversationOp, {})).body;
  const branch = 'fix/title';
  const before = await readHead(repo.path);
  propose({ projectId: project.id, workspace, branch });
  await send(id, requestTitle);
  const assistant = app.app.services.assistant;
  const original = assistant.contextSource(id);
  const busy: boolean[] = [];
  const unsubscribe = app.app.events.subscribe((event) => {
    if (event.type === ServerEventType.AssistantUpdated && event.data.id === id) busy.push(event.data.busy);
  });
  // 建工作区需先取得仓库锁并异步核对检出。同一轮事件中停止，此时 Git 还未开始创建。
  const pending = assistant.send({ ...message(id), text: '好的，开始吧！' });
  const canStop = busy.at(-1);
  const [stopped] = await Promise.all([
    assistant.abort(id),
    expect(pending).rejects.toMatchObject({ code: ErrorCode.AssistantBusy }),
  ]);
  unsubscribe();
  expect(canStop).toBe(true);
  expect(busy.at(-1)).toBe(false);
  expect.soft(await readHead(repo.path)).toEqual(before);
  expect.soft(await repo.git('branch', '--list', branch)).toBe('');
  expect.soft(await listWorktrees(repo.path)).toHaveLength(1);
  expect.soft(stopped).toMatchObject({ projectId: null, busy: false, queuePosition: null });
  expect.soft(stopped.workspace).toBeUndefined();
  expect.soft(stopped.agent).toBeUndefined();
  expect.soft(assistant.contextSource(id)).toEqual(original);
  expect((await app.call(listDevelopmentWorkspacesOp, { projectId: project.id })).body.items).toEqual([]);
  expect((await app.call(getModelSlotsOp, {})).body).toMatchObject({ inUse: 0, queued: 0 });
  expect(app.fake.prompts).toHaveLength(1);
  await send(id, '先讨论一下标题');
  expect(app.fake.prompts.at(-1)).toMatchObject({ sessionId: original.sessionId, directory: original.directory });
});

it.each(['立即', '稍后'])('确认开发后在创建前断线，%s重连只处理独立提醒', async (when) => {
  const { project, repo } = await addProject(app);
  const { id } = (await app.call(createConversationOp, { projectId: project.id })).body;
  propose({ workspace: Kind.Isolated, branch: 'fix/reconnect' });
  await send(id, requestTitle);
  const assistant = app.app.services.assistant;
  const reconnect = () => {
    app.fake.reconnect();
    app.app.events.publish({
      type: ServerEventType.RuntimeUpdated,
      data: {
        status: RuntimeStatus.Ready,
        path: 'opencode',
        version: '1.19.0',
        url: 'http://localhost',
        startedAt: 1,
        offline: false,
      },
    });
  };
  const pending = assistant.send({ ...message(id), text: '好' });
  assistant.deliverInternalMessage(id, '独立提醒', { kind: 'schedule', sourceId: 'daily' });
  app.fake.crash();
  if (when === '立即') reconnect();
  await expect(pending).rejects.toMatchObject({ code: ErrorCode.AssistantBusy });
  if (when === '稍后') reconnect();
  await app.fake.settled();
  expect(await listWorktrees(repo.path)).toHaveLength(1);
  expect(assistant.get(id).workspace).toBeUndefined();
  expect(app.fake.prompts).toHaveLength(2);
  expect(app.fake.prompts.at(-1)?.text).toContain('独立提醒');
  expect(app.fake.prompts.at(-1)?.text).toContain('Source: app');
});

it('主会话在确认后首次绑定，重启后保留上下文和原会话，默认只在本地修改', async () => {
  const { project, repo } = await addProject(app);
  const projectId = project.id;
  const { id } = (await app.call(createConversationOp, { projectId })).body;
  propose();
  await send(id, requestTitle);
  expect(app.fake.prompts.at(-1)?.system).toMatch(/project files.*suggest_development before file or shell tools/);
  expect((await app.call(listDevelopmentWorkspacesOp, { projectId })).body.items).toEqual([]);
  await app.close();
  app = await createTestApp({ dataDir: app.dataDir });
  app.fake.enqueue(script().edit('标题.txt', '新标题').text('已改好'));
  const result = await send(id, '好的，开始吧！');
  expect(result).toMatchObject({
    id,
    workspace: { kind: Kind.Direct, directory: repo.path },
    agent: { role: Role.Build },
  });
  expect(app.fake.prompts.at(-1)?.text).toContain(requestTitle);
  expect(app.fake.prompts.at(-1)?.text).toContain('Leave changes uncommitted');
  expect(await readFile(join(repo.path, '标题.txt'), 'utf8')).toBe('新标题');
});

it('只接受紧邻方案的明确同意，拒绝或改口都不创建分支，调整后按新范围开发', async () => {
  const { project, repo } = await addProject(app);
  const projectId = project.id;
  const { id } = (await app.call(createConversationOp, {})).body;
  await writeFile(join(repo.path, '草稿.txt'), '保留');
  propose({ projectId, delivery: { mode: 'push' } });
  await send(id, requestTitle);
  await send(id, '先别动');
  await send(id, '好');
  propose({ projectId, delivery: { mode: 'push' } });
  await send(id, requestTitle);
  propose({ projectId, branch: 'fix/title', delivery: { mode: 'commit' } });
  await send(id, '好，但只提交，不推送');
  expect((await app.call(listDevelopmentWorkspacesOp, { projectId })).body.items).toEqual([]);
  const result = await send(id, '就按这个来');
  expect(result).toMatchObject({ id, projectId, workspace: { kind: Kind.Isolated, branch: 'fix/title' } });
  expect(app.fake.prompts.at(-1)?.text).toContain('Commit only');
  expect(app.fake.prompts.at(-1)?.text).not.toContain('Push only');
  await send(id, '再改一处');
  expect(app.fake.prompts.at(-1)?.text).not.toContain('Commit only');
  expect(await readFile(join(repo.path, '草稿.txt'), 'utf8')).toBe('保留');
});

it('项目不明确或推荐正式任务时，单独的肯定回复不会开工作区', async () => {
  const { project } = await addProject(app);
  await addProject(app);
  const { id } = (await app.call(createConversationOp, {})).body;
  propose();
  await send(id, requestTitle);
  expect((await send(id, '好')).workspace).toBeUndefined();
  propose({ recommendation: 'task', projectId: project.id });
  await send(id, requestTitle);
  expect((await send(id, '同意')).workspace).toBeUndefined();
});

it('确认前用户切换分支时不再沿用旧的开发方案', async () => {
  const { project, repo } = await addProject(app);
  const projectId = project.id;
  const { id } = (await app.call(createConversationOp, { projectId })).body;
  propose({ workspace: 'direct', branch: 'fix/title' });
  await send(id, requestTitle);
  await repo.git('switch', '-c', 'user-work');
  const response = await app.call(sendAssistantMessageOp, { ...message(id), text: '好' });
  expect(response.status).toBeGreaterThanOrEqual(400);
  expect((await readHead(repo.path)).branch).toBe('user-work');
  expect((await app.call(listDevelopmentWorkspacesOp, { projectId })).body.items).toEqual([]);
});

it.each(['link', 'isolated', 'direct'])('原生权限恢复期间检出发生变化，不能发送旧位置的提示（%s）', async (change) => {
  const { project, main, a, b } = await threeCheckouts(app);
  const direct = change === 'direct';
  const id = direct
    ? (await app.call(openDevelopmentConversationOp, { projectId: project.id, kind: Kind.Direct })).body.id
    : b.id;
  await send(id);
  const original = await readFile(join(b.directory, '.git'), 'utf8');
  const tree = direct ? main : b;
  const current = app.fake.sessionRules;
  vi.spyOn(app.fake, 'sessionRules').mockImplementationOnce(async (input) => {
    if (change === 'link') await rewriteWorktreeLink(b.directory, await readFile(join(a.directory, '.git'), 'utf8'));
    else await tree.git('switch', '-c', 'other-during-setup');
    return current(input);
  });
  try {
    const response = await app.call(sendAssistantMessageOp, message(id));
    expect(response.status).toBe(409);
    expect(response.raw.json().error.code).toBe(ErrorCode.AssistantWorkspaceUnavailable);
    expect(app.fake.prompts).toHaveLength(1);
    if (change === 'link')
      expect(() => app.app.services.assistant.workspaceOf(b.id)).toThrow(
        expect.objectContaining({ code: ErrorCode.AssistantWorkspaceUnavailable }),
      );
  } finally {
    if (change === 'link') await rewriteWorktreeLink(b.directory, original);
    else await tree.git('switch', tree.initial.branch);
  }
  for (const place of [main, a, b]) expect(await place.snapshot()).toEqual(place.initial);
});

it('原生权限恢复期间工作区继续编辑，仍能在原会话和检出发送', async () => {
  const { main, a, b } = await threeCheckouts(app);
  await send(b.id);
  const current = app.fake.sessionRules;
  vi.spyOn(app.fake, 'sessionRules').mockImplementationOnce(async (input) => {
    await b.write('WB_ONLY.txt', 'editing\n');
    return current(input);
  });
  await send(b.id);
  expect(app.fake.prompts).toHaveLength(2);
  expect(app.fake.prompts.at(-1)).toMatchObject({ sessionId: app.fake.sessions[0]?.id, directory: b.directory });
  expect(await b.snapshot()).toEqual({ ...b.initial, untracked: 'editing\n' });
  for (const place of [main, a]) expect(await place.snapshot()).toEqual(place.initial);
});
