import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  changeWorkspaceMcpOp,
  ErrorCode,
  ExternalMcpStatus,
  MCP_ASSISTANT_SERVER_NAME,
  MCP_SERVER_NAME,
  openDevelopmentConversationOp,
  workspaceDiagnosticsOp,
  workspaceToolsOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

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
  t.fake.integrations.mcp.service = { type: 'remote', url, headers };
  t.fake.mcpServers.service = {
    status: ExternalMcpStatus.Failed,
    error: 'Connection failed at ' + url + ' using ' + headers.Authorization,
  };
  const result = await t.call(workspaceToolsOp, { id });
  expect(result.status).toBe(200);
  expect(result.body.servers.map((s) => s.name)).toEqual(['service']);
  expect(result.body.servers[0]?.error).toContain('Connection failed');
  expect(JSON.stringify(result.body)).not.toMatch(/privateFixture|secretFixture/);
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

// OpenCode 报告连接状态，清单由真实子进程按标准协议提供。
const fixture = `
import { createInterface } from 'node:readline';
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params } = JSON.parse(line);
  if (id === undefined) continue;
  const result = method === 'initialize'
    ? {protocolVersion:params.protocolVersion, serverInfo:{name:'fixture',version:'1.0.0'}, capabilities:{tools:{}}}
    : {tools:process.argv.slice(1).map(name=>({name,inputSchema:{type:'object'}}))};
  const error = method === 'tools/list' && process.argv[1] === 'invalid'
    ? {code:-32603, message:'privateFixture: permission denied'} : undefined;
  console.log(JSON.stringify({jsonrpc:'2.0',id,...(error?{error}:{result})}));
}`;
function service(name: string, ...tools: string[]) {
  t.fake.integrations.mcp[name] = {
    type: 'local',
    command: [process.execPath, '--input-type=module', '-e', fixture, ...tools],
  };
  t.fake.mcpServers[name] = { status: ExternalMcpStatus.Connected };
}
const change = (name: string, action: 'enable' | 'inspect' = 'enable') =>
  t.call(changeWorkspaceMcpOp, { id, name, action });

it('共享前缀的服务可分别启用，只在完整工具名相同时拒绝且保留原授权', async () => {
  service('git', 'status');
  service('git_lab', 'issues');
  service('other', 'invalid');
  expect((await change('git_lab')).status).toBe(200);
  expect((await change('git')).body.servers).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: 'git', allowed: ['status'] }),
      expect.objectContaining({ name: 'git_lab', allowed: ['issues'] }),
    ]),
  );
  service('git', 'status', 'lab.issues');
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
  service('reports', 'old');
  expect((await change('reports')).status).toBe(200);
  service('reports', 'invalid');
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
  service('reports', 'new');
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
