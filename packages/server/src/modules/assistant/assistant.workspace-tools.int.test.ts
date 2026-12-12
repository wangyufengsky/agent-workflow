import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  changeWorkspaceMcpOp,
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
