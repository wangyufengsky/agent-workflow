import { existsSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AssistantToolName,
  AssistantTurnStatus,
  changeWorkspaceMcpOp,
  createConversationOp,
  DevelopmentRole,
  getAssistantContextOp,
  getRuntimeOp,
  MCP_APP_CALL,
  MCP_APP_TOOLS,
  MCP_TOOL_PREFIX,
  OPENCODE_VERSION,
  PermissionDecision,
  MCP_ASSISTANT_TOOL_PREFIX as prefix,
  RuntimeStatus,
  replyAssistantPermissionOp,
  ServerEventType,
  saveDevelopmentAgentOp,
  sendAssistantMessageOp,
  updateConversationOp,
  updateSettingsOp,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { compactionProvider, type Request, type ToolReply } from '../../../test/helpers/compaction-provider.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

// OpenCode 真正调用服务时才写入。应用读取 tools/list 不计为执行。
const external = `
import {createInterface} from 'node:readline';
import {appendFileSync} from 'node:fs';
for await (const line of createInterface({input:process.stdin})){
  const {method,id,params}=JSON.parse(line);
  if (id===undefined) continue;
  if (method==='tools/call') appendFileSync(process.argv[1],'run\\n');
  const result=method==='initialize'
    ? {protocolVersion:params.protocolVersion,serverInfo:{name:'synthetic',version:'1'},capabilities:{tools:{}}}
    : method==='tools/call'
      ? {content:[{type:'text',text:'REPORT'}]}
      : {tools:[{name:'lookup',description:'Read a synthetic fixture',inputSchema:{type:'object',properties:{}}}]};
  console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
}`;
const connection = 'localprobe';
const lookup = { name: 'localprobe_lookup', args: {} };
const marker = 'KEEP_ROLE_CONTEXT';
const toolDefinition = z.object({ function: z.object({ name: z.string() }) });
const names = (request: Request) => request.tools.map((item) => toolDefinition.parse(item).function.name);
type Scope = { role: DevelopmentRole | null; external: boolean };
const general = { role: null, external: true };
const local = { role: DevelopmentRole.Build, external: false };
const connectedBuild = { ...local, external: true };
const planning = { role: DevelopmentRole.Plan, external: false };
const readonly = { role: DevelopmentRole.Readonly, external: false };

function checkRequest(request: Request, scope: Scope) {
  const tools = names(request);
  const writable = scope.role === null || scope.role === DevelopmentRole.Build;
  expect(tools).toContain('read');
  expect(tools).toContain(prefix + MCP_APP_TOOLS);
  expect(tools).toContain(prefix + MCP_APP_CALL);
  expect(tools.some((name) => name.startsWith(MCP_TOOL_PREFIX))).toBe(false);
  for (const name of ['bash', 'edit', 'write']) expect(tools.includes(name), name).toBe(writable);
  if (!writable) {
    for (const name of ['tasks_create', 'git_stage']) expect(tools).not.toContain(prefix + name);
  }
  expect(tools.includes(lookup.name)).toBe(scope.external);
  if (scope.role) expect(JSON.stringify(request.messages).includes(marker)).toBe(true);
}

function session(t: TestApp, id: string) {
  const { sessionId, directory } = t.app.services.assistant.contextSource(id);
  if (!sessionId) throw new Error('Expected a native assistant session');
  return { sessionId, directory };
}

async function prompt(t: TestApp, id: string, text: string, permission?: PermissionDecision) {
  const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
  const pending = new Map<string, Promise<number>>();
  const off = t.app.events.subscribe((event) => {
    if (event.type !== ServerEventType.AssistantUpdated || event.data.id !== id) return;
    for (const p of event.data.pendingPermissions) {
      if (pending.has(p.permissionId)) continue;
      const reply = p.permission === 'edit' && permission ? permission : PermissionDecision.Reject;
      pending.set(
        p.permissionId,
        t.call(replyAssistantPermissionOp, { id, permissionId: p.permissionId, reply }).then((r) => r.status),
      );
    }
  });
  try {
    expect((await t.call(sendAssistantMessageOp, { id, text, context: { page: 'home', params: {} } })).status).toBe(
      200,
    );
    const state = await idle;
    expect(state.usage.latest?.status).toBe(AssistantTurnStatus.Completed);
    expect(await Promise.all(pending.values())).toEqual(permission ? [200] : []);
    return state;
  } finally {
    off();
  }
}

it('@opencode 复用主会话时仅补上已变更的角色与外部授权，降级、原生追加及进程重启都核对实际工具', async () => {
  const provider = compactionProvider();
  const env = await provider.start();
  const trace = join(env.OPENCODE_TEST_HOME, 'mcp-calls');
  await writeFile(trace, '');
  const config = z.record(z.string(), z.unknown()).parse(JSON.parse(await readFile(env.OPENCODE_CONFIG, 'utf8')));
  config.mcp = {
    [connection]: { type: 'local', command: [process.execPath, '--input-type=module', '-e', external, trace] },
  };
  await writeFile(env.OPENCODE_CONFIG, JSON.stringify(config));
  const start = async (dataDir?: string) => {
    const t = await createTestApp({ realOpencode: true, env, ...(dataDir && { dataDir }) });
    await t.app.start(t.port);
    expect((await t.call(getRuntimeOp, {})).body).toMatchObject({
      status: RuntimeStatus.Ready,
      version: OPENCODE_VERSION,
    });
    return t;
  };
  let t = await start();
  try {
    expect((await t.call(updateSettingsOp, { 'ai.defaultModel': 'fixture/inventory' })).status).toBe(200);
    const { project, repo } = await addProject(t);
    const projectId = project.id;
    const custom = (
      await t.call(saveDevelopmentAgentOp, {
        projectId,
        name: 'Audit',
        description: 'Audit tooling',
        prompt: 'Only read files.',
        role: DevelopmentRole.Readonly,
        modelPreference: null,
      })
    ).body;
    const { id } = (await t.call(createConversationOp, { projectId })).body;
    const select = async (agentId: string) =>
      expect((await t.call(updateConversationOp, { id, agentId })).status).toBe(200);
    const change = async (action: 'enable' | 'disable') =>
      expect((await t.call(changeWorkspaceMcpOp, { id, name: connection, action })).status).toBe(200);
    const filePath = join(repo.path, 'marker.txt');
    const write = { name: 'write', args: { filePath, content: 'marker' } };
    const evidence = async (label: string) => {
      expect(await readFile(filePath, 'utf8')).toBe('marker');
      // 同一路径重新创建，区分会话内「始终允许」和重新发起授权。
      await rename(filePath, join(repo.path, `${label}.txt`));
    };
    async function turn(text: string, scope: Scope, call?: ToolReply, permission?: PermissionDecision) {
      const offset = provider.requests.length;
      if (call) provider.inventory.push(call);
      const { agent } = await prompt(t, id, text, permission);
      const requests = provider.requests.slice(offset).filter((r) => r.tools.length);
      const [first] = requests;
      if (!first) throw new Error('No tool-bearing provider request');
      expect(provider.inventory).toEqual([]);
      expect(agent?.role ?? null).toBe(scope.role);
      for (const request of requests) checkRequest(request, scope);
      if (agent) {
        const { budget } = (await t.call(getAssistantContextOp, { id })).body;
        const bytes = budget?.toolSizes?.externalToolBytes;
        if (scope.external) expect(bytes).toBeGreaterThan(0);
        else expect(bytes).toBe(0);
      }
      const source = session(t, id);
      return { source, rules: await t.app.services.opencode.sessionRules(source), tools: names(first) };
    }
    const ordinary = await turn('先看看', general);
    const name = AssistantToolName.SuggestDevelopment;
    const args = { projectId, reason: '只改一项', requirement: marker, recommendation: 'direct' };
    const suggestion = ordinary.tools.includes(prefix + name)
      ? { name: prefix + name, args }
      : { name: prefix + MCP_APP_CALL, args: { name, args } };
    const proposed = await turn(marker, general, suggestion);
    expect(proposed.source).toEqual(ordinary.source);
    expect(proposed.rules).toEqual(ordinary.rules);

    const build = await turn('好', local, write, PermissionDecision.Always);
    expect(build.source.sessionId).not.toBe(ordinary.source.sessionId);
    expect(build.source.directory).toBe(repo.path);
    await evidence('first');
    const again = await turn('再写一次', local, write);
    expect(again.rules).toEqual(build.rules);
    await evidence('again');
    await change('enable');
    const enabled = await turn('现在查', connectedBuild, lookup);
    expect(await readFile(trace, 'utf8')).toBe('run\n');
    await select(DevelopmentRole.Plan);
    const plan = await turn('规划', planning, write);
    expect(plan.source).toEqual(build.source);
    expect(existsSync(filePath)).toBe(false);

    // 原生端在两轮之间追加了授权。只比对进程缓存或搜索任意历史片段都会漏掉这一条。
    const extra = { permission: 'edit', pattern: '*', action: 'allow' } as const;
    await t.app.services.opencode.setPermissions({ ...plan.source, permission: [extra] });
    const restricted = await turn('继续规划', planning, write);
    expect(restricted.rules).toEqual([...plan.rules, extra, ...plan.rules.slice(enabled.rules.length)]);
    expect(existsSync(filePath)).toBe(false);
    await select(DevelopmentRole.Readonly);
    const read = await turn('只读', readonly, write);
    expect(read.rules).toEqual(restricted.rules);
    expect(existsSync(filePath)).toBe(false);
    await select(custom.id);
    const audit = await turn('检查', readonly, lookup);
    expect(audit.rules).toEqual(read.rules);
    expect(audit.tools).toEqual(read.tools);
    expect(audit.source).toEqual(build.source);

    await select(DevelopmentRole.Build);
    const restored = await turn('恢复编辑', connectedBuild, write);
    expect(restored.source).toEqual(build.source);
    expect(restored.tools).toEqual(enabled.tools);
    await evidence('restored');
    await change('disable');
    const disabled = await turn('停用后再查', local, lookup);
    expect(await readFile(trace, 'utf8')).toBe('run\n');
    const { dataDir } = t;
    await t.close();
    t = await start(dataDir);
    const resumed = await turn('重启后再改', local, write, PermissionDecision.Once);
    expect(resumed.source).toEqual(build.source);
    expect(resumed.rules).toEqual(disabled.rules);
    await evidence('resumed');
  } finally {
    await t.close();
    await provider.close();
  }
});
