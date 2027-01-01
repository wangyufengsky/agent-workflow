import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  abortAssistantOp,
  changeHostSelectionOp,
  changeWorkspaceMcpOp,
  DevelopmentRole,
  delegateConversationOp,
  ErrorCode,
  HostSelectionKind as Kind,
  MCP_ASSISTANT_TOOL_PREFIX,
  openDevelopmentConversationOp,
  PermissionDecision,
  Platform,
  replyAssistantPermissionOp,
  ServerEventType,
  ExternalMcpStatus as Status,
  sendAssistantMessageOp,
  trustDevelopmentProjectOp,
  updateConversationOp,
  workspaceToolsOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { workspaceService } from '../../../test/fakes/workspace-mcp.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';
import { host as platform } from '../../core/platform.ts';
import { lastToolRule } from '../opencode/index.ts';

let t: TestApp;
let id: string;
let projectId: string;
let directory: string;
const model = 'opencode/fake-model';
const connected = { status: Status.Connected };
const host = 'hostecho';
const dynamic = 'dynamic';
const reg = (name: string) => {
  t.fake.mcpServers[name] = connected;
};
const select = (name: string, enabled = true, kind: Kind = Kind.DynamicMcp, owner = id) =>
  t.call(changeHostSelectionOp, { id: owner, name, kind, enabled });
const view = async (owner = id) => (await t.call(workspaceToolsOp, { id: owner })).body;
const send = (owner = id) =>
  t.call(sendAssistantMessageOp, { id: owner, text: 'Check', context: { page: 'home', params: {} } });
const idle = (owner = id) =>
  waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === owner && !c.busy);
const rules = (owner = id) => {
  const session = t.app.services.assistant.contextSource(owner).sessionId;
  const current = t.fake.sessions.find((s) => s.id === session);
  if (!current) throw new Error('Missing physical session');
  return current.permission;
};
async function submit(owner = id) {
  const done = idle(owner);
  expect((await send(owner)).status).toBe(200);
  await done;
  return rules(owner);
}
const open = async () =>
  (
    await t.call(openDevelopmentConversationOp, {
      projectId,
      kind: 'direct',
      agentId: DevelopmentRole.Build,
      modelPreference: { model, variant: null },
    })
  ).body.id;
beforeEach(async () => {
  t = await createTestApp();
  const { project, repo } = await addProject(t);
  projectId = project.id;
  directory = repo.path;
  id = await open();
  reg(dynamic);
});
afterEach(() => t.close());

it('T05 宿主通配限制可以跨服务前缀，但批准和拒绝均不扩散到未选择的服务', async () => {
  t.fake.integrations.permissions = [
    { permission: '*_read', action: 'allow', pattern: '*' },
    { permission: 'dyn*_wait', action: 'deny', pattern: '*' },
    { permission: 'dynamic_?', action: 'deny', pattern: '*' },
  ];
  expect((await select(dynamic)).status).toBe(200);
  const current = await submit();
  expect(lastToolRule(current, 'dynamic_read')?.action).toBe('allow');
  expect(lastToolRule(current, 'dynamic_deep_read')?.action).toBe('allow');
  expect(lastToolRule(current, 'dynamic_wait')?.action).toBe('deny');
  expect(lastToolRule(current, 'dynamic_other')?.action).toBe('ask');
  expect(lastToolRule(current, 'unrelated_read')?.action).toBe('deny');
  expect(lastToolRule(current, 'dynamic_x')?.action).toBe('deny');
  t.fake.integrations.permissions = [{ permission: 'DYNAMIC_*', action: 'deny', pattern: '*' }];
  expect((await view()).servers.find((s) => s.name === dynamic)?.available).toBe(platform.os !== Platform.Win32);
});

it('T06 服务映射、嵌套和独立工具的冲突只暂停重叠项，不允许从插件入口启用原生或内部工具', async () => {
  const hidden = [
    'skill',
    'task',
    'bash',
    'write',
    'edit',
    'apply_patch',
    MCP_ASSISTANT_TOOL_PREFIX + 'app_call',
    'bad*',
  ];
  vi.spyOn(t.fake, 'nativeToolIds').mockResolvedValue([...hidden, 'git_lab_read', host]);
  vi.spyOn(t.fake, 'nativeTools').mockResolvedValue(
    [...hidden, 'git_lab_read', host].map((id) => ({ id, description: id, parameters: { properties: {} } })),
  );
  for (const name of ['ab.cd', 'ab cd', 'cloud', 'cloud_api', 'git', 'apply']) reg(name);
  const catalog = await view();
  expect(catalog.hostTools.map((item) => item.name)).toEqual(['git_lab_read', host]);
  expect(catalog.hostTools[0]).toMatchObject({ available: false, conflict: 'git' });
  for (const [name, other] of [
    ['ab.cd', 'ab cd'],
    ['ab cd', 'ab.cd'],
    ['cloud', 'cloud_api'],
    ['cloud_api', 'cloud'],
    ['git', 'git_lab_read'],
    ['apply', 'apply_patch'],
  ] as const) {
    expect(catalog.servers.find((s) => s.name === name)).toMatchObject({
      available: false,
      reason: 'conflict',
      conflict: other,
    });
    expect((await select(name)).body).toMatchObject({ error: { code: ErrorCode.AssistantWorkspaceToolUnavailable } });
  }
  for (const name of hidden) expect((await select(name, true, Kind.PluginTool)).status).toBe(409);
  expect((await select(dynamic)).status).toBe(200);
  expect((await select(host, true, Kind.PluginTool)).status).toBe(200);
  const active = await submit();
  expect(lastToolRule(active, 'dynamic_read')?.action).toBe('ask');
  expect(lastToolRule(active, host)?.action).toBe('ask');
  expect(lastToolRule(active, 'task')?.action).toBe('deny');
  reg('dynamic_sub');
  expect((await view()).servers.find((s) => s.name === dynamic)).toMatchObject({ selected: true, available: false });
  expect(lastToolRule(await submit(), 'dynamic_read')?.action).toBe('deny');
  t.fake.mcpServers.dynamic_sub = { status: Status.Disabled };
  expect(lastToolRule(await submit(), 'dynamic_read')?.action).toBe('ask');
});

it('T06 主机匹配规则决定只差大小写的服务及插件是否冲突', async () => {
  const insensitive = platform.os === Platform.Win32;
  reg('REPORTS');
  reg('Reports');
  reg('Releases');
  vi.spyOn(t.fake, 'nativeToolIds').mockResolvedValue(['releases_read']);
  vi.spyOn(t.fake, 'nativeTools').mockResolvedValue([{ id: 'releases_read', description: 'Release', parameters: {} }]);
  const catalog = await view();
  for (const name of ['REPORTS', 'Reports', 'Releases']) {
    expect(catalog.servers.find((s) => s.name === name)?.available).toBe(!insensitive);
    expect((await select(name)).status).toBe(insensitive ? 409 : 200);
  }
  expect(catalog.hostTools[0]?.available).toBe(!insensitive);
  expect((await select('releases_read', true, Kind.PluginTool)).status).toBe(insensitive ? 409 : 200);
  const physical = await submit();
  expect(lastToolRule(physical, 'REPORTS_read')?.action).toBe(insensitive ? 'deny' : 'ask');
  expect(lastToolRule(physical, 'releases_read')?.action).toBe(insensitive ? 'deny' : 'ask');
});
it('T08/T21 同一 ID 的新版描述生效，换模型和局部接口故障保留选择，消失后仍可停用', async () => {
  vi.spyOn(t.fake, 'nativeToolIds').mockResolvedValue([host]);
  let description = 'first';
  const list = vi
    .spyOn(t.fake, 'nativeTools')
    .mockImplementation(async (_dir, ref) =>
      ref.modelId === 'fake-model'
        ? [{ id: host, description, parameters: { properties: { query: { type: 'string' } } } }]
        : [],
    );
  expect((await select(host, true, Kind.PluginTool)).body.hostTools).toMatchObject([
    { selected: true, available: true, description: 'first', parameters: ['query'] },
  ]);
  description = 'second';
  expect((await view()).hostTools[0]?.description).toBe('second');
  const switchModel = async (value: string) =>
    expect((await t.call(updateConversationOp, { id, modelPreference: { model: value, variant: null } })).status).toBe(
      200,
    );
  await switchModel('opencode/fake-model-2');
  expect((await view()).hostTools).toMatchObject([{ selected: true, available: false, reason: 'model' }]);
  expect(lastToolRule(await submit(), host)?.action).toBe('deny');
  await switchModel(model);
  expect(lastToolRule(await submit(), host)?.action).toBe('ask');
  list.mockRejectedValueOnce(new Error('privateFixture'));
  const blocked = await view();
  expect(blocked.failed).toEqual(['tools']);
  expect(blocked.hostTools).toMatchObject([{ selected: true, reason: 'unavailable' }]);
  expect(JSON.stringify(blocked)).not.toContain('privateFixture');
  expect((await view()).hostTools).toMatchObject([{ selected: true, available: true }]);
  vi.spyOn(t.fake, 'nativeToolIds').mockResolvedValue([]);
  expect((await view()).hostTools).toMatchObject([{ selected: true, reason: 'missing' }]);
  expect((await select(host, false, Kind.PluginTool)).body.hostTools).toEqual([]);
});

it('T09/T21 同名服务由动态变静态再转回时独立启用，失联、禁用和读取失败不转换授权', async () => {
  expect((await select(dynamic)).status).toBe(200);
  workspaceService(t.fake, dynamic, 'read');
  const configured = t.fake.integrations.mcp[dynamic];
  if (!configured) throw new Error('Missing config');
  expect((await view()).servers).toMatchObject([
    { previousKind: Kind.DynamicMcp, needsReenable: true, selected: false },
  ]);
  expect(lastToolRule(await submit(), 'dynamic_read')?.action).toBe('deny');
  expect((await select(dynamic)).status).toBe(409);
  expect((await t.call(changeWorkspaceMcpOp, { id, name: dynamic, action: 'enable' })).status).toBe(200);
  expect(lastToolRule(await submit(), 'dynamic_read')?.action).toBe('allow');
  const load = vi.spyOn(t.fake, 'workspaceIntegrations').mockRejectedValue(new Error('privateFixture'));
  expect((await view()).servers).toMatchObject([{ source: 'opencode', selected: true, available: false }]);
  expect((await select(dynamic)).status).toBe(409);
  expect(lastToolRule(await submit(), 'dynamic_read')?.action).toBe('deny');
  load.mockRestore();
  expect(lastToolRule(await submit(), 'dynamic_read')?.action).toBe('allow');
  t.fake.integrations.mcp[dynamic] = { enabled: false };
  expect((await select(dynamic)).status).toBe(409);
  delete t.fake.integrations.mcp[dynamic];
  expect((await view()).servers).toMatchObject([{ source: 'runtime', previousKind: 'static', selected: false }]);
  expect(lastToolRule(await submit(), 'dynamic_read')?.action).toBe('deny');
  await select(dynamic);
  t.fake.integrations.mcp[dynamic] = configured;
  expect(lastToolRule(await submit(), 'dynamic_read')?.action).toBe('deny');
  delete t.fake.integrations.mcp[dynamic];
  delete t.fake.mcpServers[dynamic];
  expect((await view()).servers).toMatchObject([{ selected: true, available: false, reason: 'missing' }]);
  expect((await select(dynamic, false)).body.servers).toEqual([]);
});

it('T21 只有实际配置内容相符时显示项目来源，保留静态授权但不为禁用项下发规则', async () => {
  workspaceService(t.fake, 'configured', 'read');
  const config = t.fake.integrations.mcp.configured;
  if (!config) throw new Error('Missing config');
  const service = async () => (await view()).servers.find((s) => s.name === 'configured');
  expect(await service()).toMatchObject({ source: 'opencode' });
  await writeFile(join(directory, 'opencode.jsonc'), JSON.stringify({ mcp: { configured: config } }));
  expect((await t.call(trustDevelopmentProjectOp, { projectId, trusted: true })).status).toBe(204);
  expect(await service()).toMatchObject({ source: 'workspace' });
  expect((await t.call(changeWorkspaceMcpOp, { id, name: 'configured', action: 'enable' })).status).toBe(200);
  t.fake.integrations.mcp.configured = { ...config, enabled: false };
  expect(await service()).toMatchObject({ source: 'opencode', selected: true, enabled: false, available: false });
  expect(lastToolRule(await submit(), 'configured_read')?.action).toBe('deny');
});
it('T21 全局来源查询失败时仍可使用当前配置已确认的动态服务', async () => {
  t.fake.integrations.globalFailed = true;
  expect((await select(dynamic)).status).toBe(200);
  expect(lastToolRule(await submit(), 'dynamic_read')?.action).toBe('ask');
});
it('T10 同目录委派不复制开关，子会话单独选择后仍受父级撤权约束', async () => {
  await select(dynamic);
  const result = await t.call(delegateConversationOp, {
    id,
    requestId: randomUUID(),
    goal: '核对',
    expected: '列表',
    agentId: DevelopmentRole.Build,
    allowWrite: true,
    isolated: false,
  });
  expect(result.status).toBe(201);
  const child = result.body.childId;
  if (t.app.services.assistant.get(child).busy) await idle(child);
  expect(lastToolRule(rules(child), 'dynamic_read')?.action).toBe('deny');
  expect((await select(dynamic, true, Kind.DynamicMcp, child)).status).toBe(200);
  expect(lastToolRule(await submit(child), 'dynamic_read')?.action).toBe('ask');
  await select(dynamic, false);
  expect((await view(child)).servers).toMatchObject([{ selected: true, available: false, reason: 'parent' }]);
  expect(lastToolRule(await submit(child), 'dynamic_read')?.action).toBe('deny');
});

it('T11 共享目录等待期间撤销的权限不进入模型，同期增加的服务只在下一轮生效', async () => {
  const peer = await open();
  reg('new');
  await select(dynamic);
  t.fake.enqueue(script().hang());
  expect((await send(peer)).status).toBe(200);
  expect((await send()).body.busy).toBe(true);
  expect(t.fake.prompts).toHaveLength(1);
  await select(dynamic, false);
  await select('new');
  const done = idle();
  expect((await t.call(abortAssistantOp, { id: peer })).status).toBe(200);
  await done;
  expect(t.fake.prompts).toHaveLength(2);
  expect(lastToolRule(rules(), 'dynamic_read')?.action).toBe('deny');
  expect(lastToolRule(rules(), 'new_read')?.action).toBe('deny');
  expect(lastToolRule(await submit(), 'new_read')?.action).toBe('ask');
});

it('T04 同一工具的通配许可仅在对话内记忆，原生端只收到单次答复', async () => {
  await select(dynamic);
  t.fake.enqueue(
    script()
      .requestPermission('dynamic_read', ['*'], { key: 'A' })
      .requestPermission('dynamic_read', ['*'], { key: 'B' }),
  );
  const pending = waitForEvent(
    t.app.events,
    ServerEventType.AssistantUpdated,
    (c) => c.id === id && c.pendingPermissions.length > 0,
  );
  const done = idle();
  await send();
  const request = (await pending).pendingPermissions[0];
  if (!request) throw new Error('Missing permission');
  expect(request).toMatchObject({ permission: 'dynamic_read', patterns: ['*'] });
  await t.call(replyAssistantPermissionOp, {
    id,
    permissionId: request.permissionId,
    reply: PermissionDecision.Always,
  });
  await done;
  expect(t.fake.permissionReplies.map((p) => p.reply)).toEqual([PermissionDecision.Once, PermissionDecision.Once]);
});
