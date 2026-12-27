import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, rename, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { text } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import {
  AssistantPage,
  changeWorkspaceMcpOp,
  DevelopmentRole,
  delegateConversationOp,
  ErrorCode,
  openDevelopmentConversationOp,
  type PermissionRule,
  ServerEventType,
  ExternalMcpStatus as Status,
  sendAssistantMessageOp,
  trustDevelopmentProjectOp,
  updateConversationOp,
  workspaceToolsOp,
} from '@aw/shared';
import { afterEach, expect, it, vi } from 'vitest';
import { createFakeOpencode } from '../../../test/fakes/fake-opencode.ts';
import { workspaceService } from '../../../test/fakes/workspace-mcp.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { createTestRepo } from '../../../test/helpers/git.ts';
import { addProject } from '../../../test/helpers/tasks.ts';
import { DATABASE_FILE, openDatabase } from '../../core/db/database.ts';
import { checkoutIdentity } from '../git/index.ts';

let t: TestApp;
async function open() {
  t = await createTestApp();
  const { project, repo } = await addProject(t);
  const { body } = await t.call(openDevelopmentConversationOp, {
    projectId: project.id,
    kind: 'direct',
    agentId: 'build',
  });
  return { id: body.id, directory: repo.path, projectId: project.id };
}
afterEach(() => t.close());
const view = async (id: string) => (await t.call(workspaceToolsOp, { id })).body.servers;
const change = (id: string, action: 'enable' | 'disable' | 'reconnect' | 'inspect' = 'enable') =>
  t.call(changeWorkspaceMcpOp, { id, name: 'atlas', action });
function server(runtime = t.fake) {
  const config = runtime.integrations.mcp.atlas;
  if (!config || !('type' in config) || config.type !== 'local') throw new Error('Expected local atlas fixture');
  return config;
}
async function send(id: string) {
  // 在请求到达原生端时读取实际权限，不能事后从已经变化的会话猜测。
  let received: PermissionRule[] | undefined;
  const submit = t.fake.promptAssistant.bind(t.fake);
  const transport = vi.spyOn(t.fake, 'promptAssistant').mockImplementationOnce((input) => {
    received = t.fake.sessions.find((s) => s.id === input.sessionId)?.permission?.slice();
    return submit(input);
  });
  try {
    const { status } = await t.call(sendAssistantMessageOp, {
      id,
      text: '核对字段',
      context: { page: AssistantPage.Home, params: {} },
    });
    expect(status).toBe(200);
    await t.fake.settled();
    if (t.app.services.assistant.get(id).busy)
      await waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
    if (!received) throw new Error('No submitted prompt with a permission snapshot');
    return received;
  } finally {
    transport.mockRestore();
  }
}
const readRule = { permission: 'atlas_read', pattern: '*', action: 'allow' };

it('原始授权只在目录可信、已连接且原工具清单完整后绑定，升级不增加工具或保存明文配置', async () => {
  const previous = await mkdtemp(join(tmpdir(), 'aw-original-grants-'));
  await cp(fileURLToPath(new URL('../../../migrations/', import.meta.url)), previous, { recursive: true });
  const journal = join(previous, 'meta', '_journal.json');
  const old: { entries: { tag: string }[] } = JSON.parse(await readFile(journal, 'utf8'));
  const grantMigration = old.entries.findIndex(({ tag }) => tag.endsWith('_workspace_mcp_grants'));
  expect(grantMigration).toBeGreaterThan(0);
  old.entries = old.entries.slice(0, grantMigration);
  await writeFile(journal, JSON.stringify(old));
  // 先用当时的迁移建立真实旧库。只在升级后启动新版服务，不能让新版定时器读取旧表结构。
  const dataDir = await mkdtemp(join(tmpdir(), 'aw-grants-upgrade-'));
  const filename = join(dataDir, DATABASE_FILE);
  openDatabase(filename, previous).close();
  const repo = await createTestRepo();
  const directory = repo.path,
    projectId = randomUUID(),
    id = randomUUID(),
    workspace = randomUUID();
  const fake = createFakeOpencode();
  const raw = new DatabaseSync(filename);
  try {
    raw
      .prepare(`INSERT INTO projects(id,name,slug,repo_path,default_branch,created_at,updated_at)
      VALUES (?,'旧项目','legacy',?,'main',1,1)`)
      .run(projectId, directory);
    raw
      .prepare(`INSERT INTO assistant_workspaces(id,project_id,kind,directory,repo_path,branch,base_sha,original_paths,created_at,identity)
      VALUES (?,?,'direct',?,?,'main',?,'[]',1,?)`)
      .run(
        workspace,
        projectId,
        directory,
        directory,
        await repo.git('rev-parse', 'HEAD'),
        checkoutIdentity(directory),
      );
    raw
      .prepare(`INSERT INTO assistant_conversations(id,title,project_id,workspace_id,agent_id,created_at,updated_at)
      VALUES (?,'历史授权',?,?,'build',1,2)`)
      .run(id, projectId, workspace);
    expect(
      raw
        .prepare('SELECT * FROM assistant_mcp_grants')
        .columns()
        .map((c) => c.name),
    ).toEqual(['conversation_id', 'name', 'tools']);
    raw
      .prepare('INSERT INTO assistant_mcp_grants(conversation_id,name,tools) VALUES(?,?,?)')
      .run(id, 'atlas', '["read"]');
  } finally {
    raw.close();
  }
  await writeFile(join(directory, 'opencode.json'), '{}');
  await writeFile(join(directory, 'tools.json'), '["write"]');
  workspaceService(fake, 'atlas', '$file');
  fake.integrations.mcp.atlas = { ...server(fake), environment: { SECRET: 'privateFixture' } };
  t = await createTestApp({ dataDir, fake });
  const upgraded = new DatabaseSync(filename, { readOnly: true });
  try {
    const grant = () =>
      upgraded.prepare('SELECT tools,signature FROM assistant_mcp_grants WHERE conversation_id=?').get(id);
    const previousGrant = { tools: '["read"]', signature: null };
    expect(grant()).toEqual(previousGrant);
    expect((await t.call(workspaceToolsOp, { id })).status).toBe(409);
    expect(grant()).toEqual(previousGrant);
    fake.mcpServers.atlas = { status: Status.NeedsAuth };
    await t.call(trustDevelopmentProjectOp, { projectId, trusted: true });
    expect(await view(id)).toMatchObject([{ enabled: false, hasGrant: true }]);
    expect(grant()).toEqual(previousGrant);
    fake.mcpServers.atlas = { status: Status.Connected };
    expect(await view(id)).toMatchObject([{ enabled: false }]);
    expect(grant()).toEqual(previousGrant);
    await writeFile(join(directory, 'tools.json'), '["read","write"]');
    const checked = await change(id, 'inspect');
    expect(checked.body.servers).toMatchObject([{ enabled: true, tools: ['read', 'write'], allowed: ['read'] }]);
    expect(checked.raw.body).not.toContain('privateFixture');
    const bound = grant();
    expect(bound).toEqual({ tools: '["read"]', signature: expect.stringMatching(/^[a-f0-9]{64}$/) });
    const permissions = await send(id);
    expect(permissions).toContainEqual(readRule);
    expect(permissions).not.toContainEqual({ ...readRule, permission: 'atlas_write' });
    fake.integrations.mcp.atlas = { ...server(), environment: { SECRET: 'changedFixture' } };
    expect(await view(id)).toMatchObject([{ enabled: false, allowed: [], needsReenable: true }]);
    expect(await send(id)).not.toContainEqual(readRule);
    expect(grant()).toEqual(bound);
  } finally {
    upgraded.close();
  }
});

it('登录与重连沿用同一目标授权，配置来源或启动命令变化时必须重新启用', async () => {
  const { id } = await open();
  workspaceService(t.fake, 'atlas', 'read');
  expect((await change(id)).status).toBe(200);
  t.fake.mcpServers.atlas = { status: Status.NeedsAuth };
  expect(await send(id)).not.toContainEqual(readRule);
  t.fake.integrations.mcp.atlas = { ...server(), timeout: 3000, cwd: '.' };
  expect((await change(id, 'reconnect')).body.servers).toMatchObject([{ enabled: true, allowed: ['read'] }]);
  expect(await send(id)).toContainEqual(readRule);
  t.fake.integrations.globalNames.push('atlas');
  expect(await view(id)).toMatchObject([{ enabled: false, source: 'global', needsReenable: true }]);
  expect(await send(id)).not.toContainEqual(readRule);
  expect((await change(id)).status).toBe(200);
  expect(await send(id)).toContainEqual(readRule);
  workspaceService(t.fake, 'atlas', 'read', 'write');
  expect(await view(id)).toMatchObject([{ enabled: false, needsReenable: true }]);
  expect(await send(id)).not.toContainEqual(readRule);
  expect((await change(id, 'disable')).body.servers[0]?.needsReenable).toBeUndefined();
});

it('同名远端的地址、请求头或 OAuth 配置变化后，面板与下一轮均不自动连接新目标', async () => {
  const { id } = await open();
  const requests: string[] = [];
  const started = Promise.withResolvers<void>();
  const respond = Promise.withResolvers<void>();
  const remote = createServer(async (req, res) => {
    if (req.method !== 'POST') return res.writeHead(405).end();
    const packet = JSON.parse(await text(req));
    requests.push(`${req.url} ${packet.method}`);
    if (packet.id === undefined) return res.writeHead(202).end();
    if (packet.method === 'tools/list') {
      started.resolve();
      await respond.promise;
    }
    const result =
      packet.method === 'initialize'
        ? {
            protocolVersion: packet.params.protocolVersion,
            serverInfo: { name: 'fixture', version: '1.0.0' },
            capabilities: { tools: {} },
          }
        : { tools: [{ name: 'read', inputSchema: { type: 'object', properties: {} } }] };
    return res
      .writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ jsonrpc: '2.0', id: packet.id, result }));
  });
  remote.listen(0, '127.0.0.1');
  try {
    await once(remote, 'listening');
    const address = remote.address();
    if (!address || typeof address === 'string') throw new Error('Expected fixture port');
    const original = {
      type: 'remote' as const,
      url: `http://127.0.0.1:${address.port}/original`,
      headers: { Authorization: 'Bearer privateFixture', Account: 'alpha' },
      oauth: { scope: 'read', clientSecret: 'oauthFixture' },
    };
    t.fake.integrations.mcp.atlas = original;
    t.fake.mcpServers.atlas = { status: Status.Connected };
    // 真实清单已经抵达第一台服务。等待它返回时更换目标，不能在新服务名下提交原响应。
    const pending = change(id);
    try {
      await started.promise;
      t.fake.integrations = {
        ...t.fake.integrations,
        mcp: { atlas: { ...original, url: original.url.replace('/original', '/other') } },
      };
    } finally {
      respond.resolve();
    }
    expect(await pending).toMatchObject({
      status: 409,
      body: { error: { code: ErrorCode.AssistantWorkspaceToolUnavailable } },
    });
    t.fake.integrations.mcp.atlas = original;
    expect(await view(id)).toMatchObject([{ enabled: false }]);
    expect((await change(id)).status).toBe(200);
    expect(requests).toContain('/original tools/list');
    t.fake.integrations.mcp.atlas = {
      ...original,
      headers: { Account: 'alpha', Authorization: 'Bearer privateFixture' },
    };
    expect(await send(id)).toContainEqual(readRule);
    const before = [...requests];
    for (const replacement of [
      { url: original.url.replace('/original', '/other') },
      { headers: { ...original.headers, Account: 'beta' } },
      { oauth: { ...original.oauth, scope: 'write' } },
    ]) {
      t.fake.integrations.mcp.atlas = { ...original, ...replacement };
      expect(await view(id)).toMatchObject([{ enabled: false, needsReenable: true }]);
      expect(await send(id)).not.toContainEqual(readRule);
      expect(requests).toEqual(before);
    }
  } finally {
    await remote[Symbol.asyncDispose]();
  }
});

it('独立子会话显式启用也要验证父级的实际目录与配置，不允许同名不同目标或父级撤权后继续调用', async () => {
  const { id, directory, projectId } = await open();
  workspaceService(t.fake, 'atlas', 'read');
  expect((await change(id)).status).toBe(200);
  const { body: job, status } = await t.call(delegateConversationOp, {
    id,
    requestId: randomUUID(),
    goal: '核对',
    expected: '清单',
    agentId: DevelopmentRole.Build,
    allowWrite: true,
    isolated: true,
  });
  expect(status).toBe(201);
  if (t.app.services.assistant.get(job.childId).busy)
    await waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === job.childId && !c.busy);
  expect(job.directory).not.toBe(directory);
  expect((await change(job.childId)).body).toMatchObject({ error: { code: ErrorCode.AssistantDelegationScope } });
  // 设为同一绝对工作目录后，父子的目标才一致。
  const shared = { ...server(), cwd: directory };
  t.fake.integrations.mcp.atlas = shared;
  expect((await change(job.childId)).status).toBe(200);
  expect(await send(job.childId)).toContainEqual(readRule);
  const different = { ...t.fake.integrations, mcp: { atlas: { ...shared, cwd: job.directory } } };
  const configured = vi
    .spyOn(t.fake, 'workspaceIntegrations')
    .mockImplementation(async (path) => (path === directory ? different : t.fake.integrations));
  expect(await view(job.childId)).toMatchObject([{ enabled: false, allowed: [] }]);
  expect(await send(job.childId)).not.toContainEqual(readRule);
  configured.mockRestore();
  expect(await send(job.childId)).toContainEqual(readRule);
  // 只有父目录新增了可执行配置，子目录仍可启动，但不能再使用未经核实的父级授权。
  await writeFile(join(directory, 'opencode.json'), '{}');
  expect(await send(job.childId)).not.toContainEqual(readRule);
  await t.call(trustDevelopmentProjectOp, { projectId, trusted: true });
  expect(await send(job.childId)).toContainEqual(readRule);
  expect((await change(id, 'disable')).status).toBe(200);
  expect(await send(job.childId)).not.toContainEqual(readRule);
  expect(await view(job.childId)).toMatchObject([{ enabled: false, hasGrant: true, allowed: [] }]);
  expect((await change(job.childId, 'disable')).status).toBe(200);
  expect((await change(id)).status).toBe(200);
  expect(await send(job.childId)).not.toContainEqual(readRule);
  expect(await send(id)).toContainEqual(readRule);
});

it('本地服务的独立工作目录被另一目录替换后，重连不继承原授权', async () => {
  const { id, directory } = await open();
  const cwd = join(directory, 'reporter');
  await mkdir(cwd);
  await writeFile(join(cwd, 'tools.json'), '["read"]');
  workspaceService(t.fake, 'atlas', '$file');
  t.fake.integrations.mcp.atlas = { ...server(), cwd: 'reporter' };
  expect((await change(id)).status).toBe(200);
  expect(await send(id)).toContainEqual(readRule);
  await rename(cwd, join(directory, 'previous'));
  await mkdir(cwd);
  await writeFile(join(cwd, 'tools.json'), '["read","other"]');
  expect((await change(id, 'reconnect')).status).toBe(200);
  expect.soft(await send(id)).not.toContainEqual(readRule);
  expect(await view(id)).toMatchObject([{ enabled: false, needsReenable: true }]);
  expect((await change(id)).status).toBe(200);
  expect(await send(id)).toContainEqual(readRule);
});

it.each(['本对话', '独立对话', '同名新目标'])('原生会话创建期间变更授权，在实际提交前核对 %s', async (scope) => {
  const { id, projectId } = await open();
  const { body: peer } = await t.call(openDevelopmentConversationOp, { projectId, kind: 'direct', agentId: 'build' });
  workspaceService(t.fake, 'atlas', 'read');
  expect((await change(id)).status).toBe(200);
  expect((await change(peer.id)).status).toBe(200);
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const create = t.fake.createSession.bind(t.fake);
  const binding = vi.spyOn(t.fake, 'createSession').mockImplementationOnce(async (input) => {
    const result = await create(input);
    entered.resolve();
    await gate.promise;
    return result;
  });
  const pending = send(id);
  try {
    await entered.promise;
    if (scope === '同名新目标') {
      workspaceService(t.fake, 'atlas', 'read', 'more');
      expect((await change(id)).status).toBe(200);
    } else expect((await change(scope === '本对话' ? id : peer.id, 'disable')).status).toBe(200);
  } finally {
    gate.resolve();
    binding.mockRestore();
  }
  const rules = await pending;
  if (scope === '同名新目标') {
    expect(rules).not.toContainEqual(readRule);
    expect(rules).not.toContainEqual({ ...readRule, permission: 'atlas_more' });
    expect(await send(id)).toContainEqual({ ...readRule, permission: 'atlas_more' });
  } else if (scope === '本对话') {
    expect(rules).not.toContainEqual(readRule);
    expect(await send(peer.id)).toContainEqual(readRule);
  } else {
    expect(rules).toContainEqual(readRule);
    expect(await send(peer.id)).not.toContainEqual(readRule);
  }
});

it('同目录会话在清单解析中连接同名前缀服务，只撤回真实冲突的原生工具', async () => {
  const { id, projectId } = await open();
  const { body: peer } = await t.call(openDevelopmentConversationOp, { projectId, kind: 'direct', agentId: 'build' });
  workspaceService(t.fake, 'git', 'status', 'lab.issues');
  workspaceService(t.fake, 'git_lab', 'issues');
  t.fake.mcpServers.git_lab = { status: Status.Disabled };
  expect((await t.call(changeWorkspaceMcpOp, { id, name: 'git', action: 'enable' })).status).toBe(200);
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const status = t.fake.mcpStatus.bind(t.fake);
  const paused = vi.spyOn(t.fake, 'mcpStatus').mockImplementationOnce(async (directory) => {
    const initial = { ...(await status(directory)) };
    entered.resolve();
    await gate.promise;
    return initial;
  });
  const pending = send(id);
  try {
    await entered.promise;
    expect((await t.call(changeWorkspaceMcpOp, { id: peer.id, name: 'git_lab', action: 'connect' })).status).toBe(200);
  } finally {
    gate.resolve();
    paused.mockRestore();
  }
  const permissions = await pending;
  expect(permissions).toContainEqual({ ...readRule, permission: 'git_status' });
  expect(permissions).not.toContainEqual({ ...readRule, permission: 'git_lab_issues' });
});

it('切到 Plan 或原服务不再列出时仍可撤销自己已存的授权，恢复配置后不再自动允许', async () => {
  const { id } = await open();
  workspaceService(t.fake, 'atlas', 'read');
  expect((await change(id)).status).toBe(200);
  expect((await t.call(updateConversationOp, { id, agentId: DevelopmentRole.Plan })).status).toBe(200);
  expect(await view(id)).toMatchObject([{ hasGrant: true, enabled: false, allowed: [] }]);
  expect((await change(id, 'disable')).status).toBe(200);
  expect((await t.call(updateConversationOp, { id, agentId: DevelopmentRole.Build })).status).toBe(200);
  expect(await send(id)).not.toContainEqual(readRule);
  expect((await change(id)).status).toBe(200);
  delete t.fake.mcpServers.atlas;
  delete t.fake.integrations.mcp.atlas;
  expect((await t.call(workspaceToolsOp, { id })).body).toMatchObject({ servers: [], unavailableGrants: ['atlas'] });
  const off = await change(id, 'disable');
  expect(off.status).toBe(200);
  expect(off.body.unavailableGrants).toBeUndefined();
  workspaceService(t.fake, 'atlas', 'read');
  expect(await send(id)).not.toContainEqual(readRule);
});
