import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AssistantPage,
  AssistantToolName,
  changeWorkspaceMcpOp,
  confirmAssistantCallOp,
  DevelopmentRole,
  ErrorCode,
  ExternalMcpStatus,
  listConfirmationsOp,
  listDelegationsOp,
  MCP_ASSISTANT_SERVER_NAME,
  MCP_SERVER_NAME,
  openDevelopmentConversationOp,
  PermissionMode,
  ServerEventType,
  sendAssistantMessageOp,
  setConversationPermissionModeOp,
  workspaceDiagnosticsOp,
  workspaceToolsOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { workspaceService } from '../../../test/fakes/workspace-mcp.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';
import { DATABASE_FILE, openReadOnlyDatabase } from '../../core/db/database.ts';
import { createWorkspaceMcpCatalog } from './assistant.workspace-mcp.ts';

let t: TestApp;
let id: string;
let directory: string;
beforeEach(async () => {
  t = await createTestApp();
  const { project, repo } = await addProject(t);
  directory = repo.path;
  id = (await t.call(openDevelopmentConversationOp, { projectId: project.id, kind: 'direct', agentId: 'build' })).body
    .id;
});
afterEach(() => t.close());

it('故障原因可见，控制连接不可操作，授权头与远程 URL 查询凭据不进入工作台', async () => {
  const url = 'https://fixture.invalid/?token=secretFixture';
  const headers = { Authorization: 'Bearer privateFixture' };
  t.fake.integrations.mcp.service = { type: 'remote', url, headers, oauth: { clientSecret: 'oauthFixture' } };
  t.fake.mcpServers.service = {
    status: ExternalMcpStatus.Failed,
    error: `Connection failed at ${url} using ${headers.Authorization} oauthFixture`,
  };
  const result = await t.call(workspaceToolsOp, { id });
  expect(result.status).toBe(200);
  expect(result.body.servers.map((s) => s.name)).toEqual(['service']);
  expect(result.body.servers[0]?.error).toContain('Connection failed');
  expect(JSON.stringify(result.body)).not.toMatch(/privateFixture|secretFixture|oauthFixture/);
  for (const name of [MCP_SERVER_NAME, MCP_ASSISTANT_SERVER_NAME, 'unknown']) {
    expect((await t.call(changeWorkspaceMcpOp, { id, name, action: 'disconnect' })).status).toBe(409);
  }
});
it('命令不可用时显示明确故障，不把未报告或非匹配语言服务当作无错误', async () => {
  t.fake.integrations.lsp = { missing: { command: [join(directory, 'nonexistent')], extensions: ['.ts'] } };
  await writeFile(join(directory, 'file.ts'), 'broken');
  const response = await t.call(workspaceDiagnosticsOp, { id, paths: ['file.ts'] });
  expect(response.body).toMatchObject({ reports: [{ path: 'file.ts', problem: expect.any(String), items: [] }] });
  expect((await t.call(workspaceDiagnosticsOp, { id, paths: ['README.md'] })).body).toEqual({ reports: [] });
  expect((await t.call(workspaceDiagnosticsOp, { id, paths: ['../file.ts'] })).status).toBeGreaterThanOrEqual(400);
});

const service = (name: string, ...tools: string[]) => workspaceService(t.fake, name, ...tools);
const change = (name: string, action: 'enable' | 'inspect' = 'enable') =>
  t.call(changeWorkspaceMcpOp, { id, name, action });
// 同一服务热更新工具时，命令、工作目录和来源均保持不变。
const setTools = (...tools: string[]) => writeFile(join(directory, 'tools.json'), JSON.stringify(tools));
const readCatalog = (database: ReturnType<typeof openReadOnlyDatabase>, env: NodeJS.ProcessEnv = {}) =>
  createWorkspaceMcpCatalog(database.db, t.fake, () => env, t.app.services.assistant.runDirectory);

it('跨项目单次批准 Build 只授予目标工作，不沿用父会话同名外部 MCP 的开关', async () => {
  const { project } = await addProject(t);
  service('atlas', 'read');
  expect((await change('atlas')).status).toBe(200);
  await t.call(setConversationPermissionModeOp, { id, permissionMode: PermissionMode.Full });
  t.fake.enqueue(
    script().callAppTool(AssistantToolName.SessionSpawn, {
      projectId: project.id,
      goal: '核对字段',
      role: DevelopmentRole.Build,
    }),
  );
  const sent = await t.call(sendAssistantMessageOp, {
    id,
    text: '请另一个项目核对',
    context: { page: AssistantPage.Home, params: {} },
  });
  expect(sent.status).toBe(200);
  await t.fake.settled();
  const [card] = (await t.call(listConfirmationsOp, { id })).body.items;
  if (!card) throw new Error('Expected a cross-project approval');
  expect((await t.call(listDelegationsOp, { id })).body.items).toHaveLength(0);
  expect((await t.call(confirmAssistantCallOp, { id: card.id })).body.result?.ok).toBe(true);
  const [child] = (await t.call(listDelegationsOp, { id })).body.items;
  if (!child) throw new Error('Expected a delegated worktree');
  if (t.app.services.assistant.get(child.childId).busy)
    await waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === child.childId && !c.busy);
  const active = { permission: 'atlas_read', pattern: '*', action: 'allow' };
  expect(t.fake.sessions.find((session) => session.directory === directory)?.permission).toContainEqual(active);
  const delegated = t.fake.sessions.find((session) => session.directory === child.directory);
  expect(delegated?.permission).toBeDefined();
  expect(delegated?.permission).not.toContainEqual(active);
  expect((await t.call(workspaceToolsOp, { id: child.childId })).body.servers).toMatchObject([
    { name: 'atlas', enabled: false },
  ]);
  expect((await t.call(workspaceToolsOp, { id })).body.servers).toMatchObject([
    { name: 'atlas', enabled: true, allowed: ['read'] },
  ]);
});

it('预算沿用本轮实际权限和已检查定义，不为读取预算再次启动服务或查询目录', async () => {
  const log = join(directory, 'discovery.log');
  const database = openReadOnlyDatabase(join(t.dataDir, DATABASE_FILE));
  try {
    const catalog = readCatalog(database, { COUNT_DISCOVERY: '1' });
    const bytes = () => catalog.externalTools(directory, id, DevelopmentRole.Build)?.externalToolBytes;
    const refresh = () => catalog.rules(directory, id, DevelopmentRole.Build).then((result) => result.rules);
    expect(bytes()).toBeUndefined();
    expect(catalog.externalTools(directory, id, undefined)?.externalToolBytes).toBeUndefined();
    await refresh();
    expect(bytes()).toBe(0);
    service('atlas', 'read', 'wait');
    expect((await change('atlas')).status).toBe(200);
    const [rules, names] = await Promise.all([refresh(), catalog.names(directory, 'atlas', t.fake.integrations)]);
    expect(rules.map((rule) => rule.permission)).toEqual(['atlas_read', 'atlas_wait']);
    expect(names).toEqual(['read', 'wait']);
    // 同一组定义在真实 OpenCode 本地模型端点的 UTF-8 JSON 体积，见 57 U6。
    expect(bytes()).toBe(351);
    const digests = catalog.externalTools(directory, id, DevelopmentRole.Build)?.externalToolDigests;
    expect(digests).toHaveLength(2);
    expect(catalog.externalTools(directory, id, DevelopmentRole.Readonly)?.externalToolBytes).toBe(0);
    expect(catalog.externalTools(directory, id, DevelopmentRole.Plan)?.externalToolBytes).toBe(0);
    expect(catalog.externalTools(directory, 'other', DevelopmentRole.Build)?.externalToolBytes).toBeUndefined();
    expect(
      catalog.externalTools(join(directory, 'other'), id, DevelopmentRole.Build)?.externalToolBytes,
    ).toBeUndefined();
    await refresh();
    expect(bytes()).toBe(351);
    expect(catalog.externalTools(directory, id, DevelopmentRole.Build)?.externalToolDigests).toEqual(digests);
    expect(await readFile(log, 'utf8')).toBe('list\n');
    const inFlight = refresh();
    catalog.grantChanged('other', 'unrelated');
    await inFlight;
    expect(bytes()).toBe(351);
    catalog.grantChanged('other', 'atlas');
    expect(bytes()).toBe(351);
    catalog.grantChanged(id, 'atlas');
    expect(bytes()).toBeUndefined();
    const revoked = refresh();
    catalog.grantChanged(id, 'atlas');
    await revoked;
    expect(bytes()).toBeUndefined();
    await refresh();
    expect(bytes()).toBe(351);
    t.fake.crash();
    t.fake.reconnect();
    expect(bytes()).toBeUndefined();
    expect((await t.call(changeWorkspaceMcpOp, { id, name: 'atlas', action: 'disable' })).status).toBe(200);
    await refresh();
    expect(bytes()).toBe(0);
    expect(await readFile(log, 'utf8')).toBe('list\n');
  } finally {
    database.close();
  }
});

it('归属冲突仅扣除被阻止的定义，断开连接的服务不占当前预算', async () => {
  service('git', 'status', 'lab.issues');
  expect((await change('git')).status).toBe(200);
  const database = openReadOnlyDatabase(join(t.dataDir, DATABASE_FILE));
  try {
    const catalog = readCatalog(database);
    const bytes = () => catalog.externalTools(directory, id, DevelopmentRole.Build)?.externalToolBytes;
    const refresh = () => catalog.rules(directory, id, DevelopmentRole.Build).then((result) => result.rules);
    await refresh();
    const both = bytes();
    service('git_lab', 'issues');
    expect((await refresh()).map((rule) => rule.permission)).toEqual(['git_status']);
    expect(bytes()).toBeGreaterThan(0);
    expect(both).toBeGreaterThan(bytes() ?? Infinity);
    catalog.invalidate(directory, 'git_lab');
    expect(bytes()).toBeUndefined();
    t.fake.mcpServers.git_lab = { status: ExternalMcpStatus.Disabled };
    await refresh();
    expect(bytes()).toBe(both);
    t.fake.mcpServers.git = { status: ExternalMcpStatus.Disabled };
    await refresh();
    expect(bytes()).toBe(0);
  } finally {
    database.close();
  }
});

it('同名服务更改工作目录或移除配置后按新清单核定归属和预算，不沿用旧允许项', async () => {
  await mkdir(join(directory, 'lab.issues'));
  service('git', '$cwd');
  service('git_lab', 'issues');
  expect((await change('git_lab')).status).toBe(200);
  const database = openReadOnlyDatabase(join(t.dataDir, DATABASE_FILE));
  try {
    const catalog = readCatalog(database);
    const refresh = () => catalog.rules(directory, id, DevelopmentRole.Build).then((result) => result.rules);
    const bytes = () => catalog.externalTools(directory, id, DevelopmentRole.Build)?.externalToolBytes;
    expect((await refresh()).map((rule) => rule.permission)).toEqual(['git_lab_issues']);
    const original = bytes();
    const git = t.fake.integrations.mcp.git;
    if (!git || !('type' in git) || git.type !== 'local') throw new Error('Missing fixture');
    t.fake.integrations.mcp.git = { ...git, cwd: 'lab.issues' };
    expect(await refresh()).toEqual([]);
    expect(bytes()).toBe(0);
    expect((await change('git_lab')).status).toBe(409);
    const result = await t.call(workspaceToolsOp, { id });
    expect(result.body.servers.find((s) => s.name === 'git_lab')).toMatchObject({
      allowed: ['issues'],
      blocked: [{ tool: 'git_lab_issues', other: 'git', reason: 'conflict' }],
    });
    t.fake.integrations.mcp.git = git;
    expect(await refresh()).toHaveLength(1);
    expect(bytes()).toBe(original);
    delete t.fake.integrations.mcp.git;
    expect(await refresh()).toEqual([]);
    expect(bytes()).toBe(0);
  } finally {
    database.close();
  }
});

it.each(['读取配置', '核实清单后的目标'])('启用请求尚在%s时撤权，已撤销的旧请求不能写回授权', async (phase) => {
  service('atlas', 'read');
  expect((await change('atlas')).status).toBe(200);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const config = vi.spyOn(t.fake, 'workspaceIntegrations');
  if (phase === '核实清单后的目标') config.mockResolvedValueOnce(t.fake.integrations);
  config.mockImplementationOnce(async () => {
    started.resolve();
    await release.promise;
    return t.fake.integrations;
  });
  const pending = change('atlas');
  try {
    await started.promise;
    const off = await t.call(changeWorkspaceMcpOp, { id, name: 'atlas', action: 'disable' });
    expect(off.body.servers).toMatchObject([{ name: 'atlas', enabled: false }]);
  } finally {
    release.resolve();
  }
  expect.soft((await pending).status).toBe(409);
  expect((await t.call(workspaceToolsOp, { id })).body.servers).toMatchObject([{ name: 'atlas', enabled: false }]);
});

it('重启后同名服务换目录仍提供同名工具，新目标不继承已批准目录的权限', async () => {
  service('atlas', 'read');
  const original = t.fake.integrations.mcp.atlas;
  if (!original || !('type' in original) || original.type !== 'local') throw new Error('Missing fixture');
  expect((await change('atlas')).body.servers).toMatchObject([{ name: 'atlas', enabled: true }]);
  await mkdir(join(directory, 'other'));
  const { dataDir, fake } = t;
  await t.close();
  fake.integrations.mcp.atlas = { ...original, cwd: 'other' };
  t = await createTestApp({ dataDir, fake });
  const view = await t.call(workspaceToolsOp, { id });
  expect.soft(view.body.servers).toMatchObject([{ name: 'atlas', enabled: false, allowed: [], needsReenable: true }]);
  const database = openReadOnlyDatabase(join(dataDir, DATABASE_FILE));
  try {
    const catalog = readCatalog(database);
    const refresh = () => catalog.rules(directory, id, DevelopmentRole.Build).then((result) => result.rules);
    expect.soft(await refresh()).toEqual([]);
    expect.soft(catalog.externalTools(directory, id, DevelopmentRole.Build)?.externalToolBytes).toBe(0);
    expect((await change('atlas')).body.servers).toMatchObject([{ name: 'atlas', enabled: true }]);
    expect((await refresh()).map((rule) => rule.permission)).toEqual(['atlas_read']);
  } finally {
    database.close();
  }
});

it('撤权与权限解析并发时，迟到的清单不能再次发放权限或恢复旧估值', async () => {
  service('atlas', 'read');
  expect((await change('atlas')).status).toBe(200);
  const database = openReadOnlyDatabase(join(t.dataDir, DATABASE_FILE));
  const release = Promise.withResolvers<void>();
  try {
    const catalog = readCatalog(database);
    vi.spyOn(t.fake, 'workspaceIntegrations').mockImplementationOnce(async () => {
      await release.promise;
      return t.fake.integrations;
    });
    const stale = catalog.names(directory, 'atlas', t.fake.integrations);
    catalog.invalidate(directory, 'atlas');
    await expect(stale).rejects.toMatchObject({ code: ErrorCode.AssistantWorkspaceToolUnavailable });
    expect(catalog.cachedNames(directory, 'atlas', t.fake.integrations)).toBeUndefined();
    const inFlight = catalog.rules(directory, id, DevelopmentRole.Build).then((result) => result.rules);
    expect((await t.call(changeWorkspaceMcpOp, { id, name: 'atlas', action: 'disable' })).status).toBe(200);
    catalog.grantChanged(id, 'atlas');
    release.resolve();
    expect(await inFlight).toEqual([]);
    expect(catalog.externalTools(directory, id, DevelopmentRole.Build)?.externalToolBytes).toBeUndefined();
  } finally {
    release.resolve();
    database.close();
  }
});

it('共享前缀的服务可分别启用，只在完整工具名相同时拒绝且保留原授权', async () => {
  service('git', '$file');
  await setTools('status');
  service('git_lab', 'issues');
  service('other', 'invalid');
  expect((await change('git_lab')).status).toBe(200);
  expect((await change('git')).body.servers).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: 'git', allowed: ['status'] }),
      expect.objectContaining({ name: 'git_lab', allowed: ['issues'] }),
    ]),
  );
  await setTools('status', 'lab.issues');
  expect((await change('git', 'inspect')).status).toBe(200);
  for (const name of ['git', 'git_lab']) {
    const conflict = await change(name);
    expect(conflict.status).toBe(409);
    expect(conflict.body).toMatchObject({
      error: {
        code: ErrorCode.AssistantWorkspaceToolUnavailable,
        details: {
          name,
          reason: 'conflict',
          other: name === 'git' ? 'git_lab' : 'git',
          tool: 'git_lab_issues',
        },
      },
    });
  }
  const result = await t.call(workspaceToolsOp, { id });
  expect(result.body.servers.find((server) => server.name === 'git')?.allowed).toEqual(['status']);
  expect(result.body.servers.find((server) => server.name === 'git_lab')?.allowed).toEqual(['issues']);
});

it('已连接时清单读取失败返回独立错误，保留授权并可修正后重查', async () => {
  service('reports', '$file');
  await setTools('old');
  expect((await change('reports')).status).toBe(200);
  await setTools('invalid');
  for (const action of ['inspect', 'enable'] as const) {
    const failed = await change('reports', action);
    expect(failed.status).toBe(409);
    expect(failed.body).toMatchObject({
      error: { code: ErrorCode.AssistantWorkspaceToolUnavailable, details: { name: 'reports', reason: 'list' } },
    });
    expect(failed.raw.body).not.toContain('privateFixture');
  }
  service('calendar', 'today');
  const result = await change('calendar');
  expect(result.body.servers).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: 'reports', status: ExternalMcpStatus.Connected, allowed: ['old'] }),
      expect.objectContaining({ name: 'calendar', allowed: ['today'] }),
    ]),
  );
  await setTools('new');
  const checked = await change('reports', 'inspect');
  expect(checked.body.servers.find((server) => server.name === 'reports')).toMatchObject({
    tools: ['new'],
    allowed: ['old'],
  });
  expect((await change('reports')).body.servers.find((server) => server.name === 'reports')?.allowed).toEqual(['new']);
});

it('重连后清单不可读时仅暂停可能冲突的授权，重新检查成功后沿用原授权', async () => {
  service('git', 'status', 'lab_issues');
  expect((await change('git')).status).toBe(200);
  service('git_lab', 'invalid');
  const getGrant = async () => (await t.call(workspaceToolsOp, { id })).body.servers.find((s) => s.name === 'git');
  expect(await getGrant()).toMatchObject({
    allowed: ['status', 'lab_issues'],
    blocked: [{ tool: 'git_lab_issues', other: 'git_lab', reason: 'list' }],
  });
  service('git_lab', 'users');
  expect((await change('git_lab', 'inspect')).status).toBe(200);
  const grant = await getGrant();
  expect(grant?.blocked).toBeUndefined();
  expect(grant?.allowed).toEqual(['status', 'lab_issues']);
});
