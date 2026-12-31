import { existsSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AssistantConfirmationStatus,
  AssistantToolName,
  AssistantTurnStatus,
  assistantToolName,
  changeWorkspaceMcpOp,
  confirmAssistantCallOp,
  createConversationOp,
  DevelopmentRole,
  ErrorCode,
  GitCheckoutKind,
  getAssistantContextOp,
  getRuntimeOp,
  gitStageOp,
  TranscriptEntryKind as Kind,
  listConfirmationsOp,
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
import type { TestApp } from '../../../test/helpers/app.ts';
import { threeCheckouts } from '../../../test/helpers/checkouts.ts';
import { compactionProvider, type Request, type ToolReply } from '../../../test/helpers/compaction-provider.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { createScriptedApp } from '../../../test/helpers/local-opencode.ts';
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
  expect(tools.includes(prefix + AssistantToolName.SuggestDevelopment)).toBe(scope.role === null);
  expect(tools.some((name) => name.startsWith(MCP_TOOL_PREFIX))).toBe(false);
  for (const name of ['bash', 'edit', 'write']) expect(tools.includes(name), name).toBe(writable);
  // 迁移后可写角色也没有直连入口，授权结果必须通过实际调用核对。
  for (const name of ['tasks_create', 'git_stage']) expect(tools).not.toContain(prefix + name);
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
  const pending = new Map<string, Promise<{ permission: string; status: number }>>();
  const off = t.app.events.subscribe((event) => {
    if (event.type !== ServerEventType.AssistantUpdated || event.data.id !== id) return;
    for (const p of event.data.pendingPermissions) {
      if (pending.has(p.permissionId)) continue;
      const reply = p.permission === 'edit' && permission ? permission : PermissionDecision.Reject;
      pending.set(
        p.permissionId,
        t
          .call(replyAssistantPermissionOp, { id, permissionId: p.permissionId, reply })
          .then((r) => ({ permission: p.permission, status: r.status })),
      );
    }
  });
  try {
    expect((await t.call(sendAssistantMessageOp, { id, text, context: { page: 'home', params: {} } })).status).toBe(
      200,
    );
    const state = await idle;
    expect(state.usage.latest?.status).toBe(AssistantTurnStatus.Completed);
    expect(await Promise.all(pending.values())).toEqual(permission ? [{ permission: 'edit', status: 200 }] : []);
    return state;
  } finally {
    off();
  }
}

async function start(env: { OPENCODE_CONFIG: string }, dataDir?: string) {
  const t = await createScriptedApp(env.OPENCODE_CONFIG, { ...(dataDir && { dataDir }) });
  expect((await t.call(getRuntimeOp, {})).body).toMatchObject({
    status: RuntimeStatus.Ready,
    version: OPENCODE_VERSION,
  });
  return t;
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
  let t = await start(env);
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
    const suggestion = { name: prefix + name, args };
    const proposed = await turn(marker, general, suggestion);
    expect(proposed.source).toEqual(ordinary.source);
    expect(proposed.rules).toEqual(ordinary.rules);

    // 确认只批准这一个开发回合。后续用户消息要单独决定是否记住同一路径。
    const build = await turn('好', local, write);
    expect(build.source.sessionId).not.toBe(ordinary.source.sessionId);
    expect(build.source.directory).toBe(repo.path);
    await evidence('first');
    const next = await turn('再写一次', local, write, PermissionDecision.Always);
    expect(next.source).toEqual(build.source);
    expect(next.rules).toEqual(build.rules);
    await evidence('permitted');
    const again = await turn('继续编辑同一个文件', local, write);
    expect(again.rules).toEqual(build.rules);
    await evidence('again');
    expect(t.app.services.assistant.history(id).entries.filter((e) => e.kind === Kind.PermissionReply)).toMatchObject([
      { data: { reply: PermissionDecision.Once, automatic: true } },
      { data: { reply: PermissionDecision.Always, automatic: false } },
      { data: { reply: PermissionDecision.Once, automatic: true } },
    ]);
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
    t = await start(env, dataDir);
    const resumed = await turn('重启后再改', local, write, PermissionDecision.Once);
    expect(resumed.source).toEqual(build.source);
    expect(resumed.rules).toEqual(disabled.rules);
    await evidence('resumed');
  } finally {
    await t.close();
    await provider.close();
  }
});

it('@opencode 目录边界自动拒绝后模型能解释原因，人工拒绝编辑后不会再次请求', async () => {
  const provider = compactionProvider();
  const t = await start(await provider.start());
  try {
    expect((await t.call(updateSettingsOp, { 'ai.defaultModel': 'fixture/inventory' })).status).toBe(200);
    const { b } = await threeCheckouts(t);
    const { id } = (await t.call(createConversationOp, {})).body;
    const filePath = join(b.directory, 'marker.txt');
    const original = await b.snapshot();
    const contents = await readFile(filePath, 'utf8');
    const entries = (id: string) => t.app.services.assistant.history(id).entries;
    // 按本轮发出的文本筛选，拒绝后即使丢了全部工具也要计入后续请求。
    const requests = (text: string) =>
      provider.requests.filter((r) =>
        r.messages.some((message) => message.role === 'user' && JSON.stringify(message.content).includes(text)),
      );
    const readRequest = '尝试读文件，权限不够请解释原因，不要再试。';
    provider.inventory.push({ name: 'read', args: { filePath } });
    const receipt = waitForEvent(
      t.app.events,
      ServerEventType.AssistantTranscript,
      (e) => e.conversationId === id && e.entries.some((item) => item.kind === Kind.ToolResult),
    );
    await Promise.all([prompt(t, id, readRequest), receipt]);
    expect(entries(id).filter((e) => e.kind === Kind.PermissionReply)).toMatchObject([
      { data: { reply: PermissionDecision.Reject, automatic: true } },
    ]);
    expect(entries(id).filter((e) => e.kind === Kind.ToolResult)).toMatchObject([
      { data: { tool: 'read', status: 'error' } },
    ]);
    const reads = requests(readRequest);
    expect(reads).toHaveLength(2);
    const feedback = reads.at(-1)?.messages.at(-1);
    expect(feedback?.role).toBe('tool');
    expect(JSON.stringify(feedback?.content)).toMatch(/outside.*directory/i);
    expect(JSON.stringify(provider.requests)).not.toContain(contents.trim());
    expect(entries(id).filter((e) => e.kind === Kind.Text)).toMatchObject([{ data: { text: 'ok' } }]);

    const writeRequest = '尝试新建文件。';
    const target = join(b.directory, 'new.txt');
    provider.inventory.push({ name: 'write', args: { filePath: target, content: 'change' } });
    await prompt(t, b.id, writeRequest, PermissionDecision.Reject);
    expect(entries(b.id).filter((e) => e.kind === Kind.PermissionReply)).toMatchObject([
      { data: { reply: PermissionDecision.Reject, automatic: false } },
    ]);
    expect(requests(writeRequest)).toHaveLength(1);
    expect(existsSync(target)).toBe(false);
    expect(await b.snapshot()).toEqual(original);
  } finally {
    await t.close();
    await provider.close();
  }
});

const stage = assistantToolName(gitStageOp.id);
const stageArgs = { paths: ['marker.txt'] };
const knownStage = { name: prefix + MCP_APP_CALL, args: { name: stage, args: stageArgs } };
const describeStage = { name: prefix + MCP_APP_TOOLS, args: { action: 'describe', query: stage } };

async function probeStage(
  t: TestApp,
  provider: ReturnType<typeof compactionProvider>,
  id: string,
  role: DevelopmentRole,
  call: ToolReply,
) {
  const before = t.app.services.assistant.history(id).entries.at(-1)?.seq ?? 0;
  const offset = provider.requests.length;
  const result = waitForEvent(
    t.app.events,
    ServerEventType.AssistantTranscript,
    (e) => e.conversationId === id && e.entries.some((item) => item.kind === Kind.ToolResult && item.seq > before),
  );
  const wrapped = call.name === prefix + MCP_APP_CALL;
  const question = wrapped ? '暂存 marker.txt。' : '核对暂存操作需要的参数。';
  const text = t.app.services.assistant.get(id).usage.turns ? question : `${marker}\n${question}`;
  provider.inventory.push(call);
  const [state] = await Promise.all([prompt(t, id, text), result]);
  expect(state.agent?.role).toBe(role);
  expect(provider.inventory).toEqual([]);
  const requests = provider.requests.slice(offset).filter((r) => r.tools.length);
  expect(requests.length).toBeGreaterThan(0);
  for (const request of requests) checkRequest(request, { role, external: false });
  const replies = requests.map((r) => r.messages.at(-1)).filter((m) => m?.role === 'tool');
  expect(replies).toHaveLength(1);
  const feedback = JSON.stringify(replies[0]?.content);

  // 真实请求保留外层协议，助手历史只有通过授权和校验后才记录业务身份。
  const source = session(t, id);
  const events = t.app.services.assistant
    .history(id)
    .entries.filter((e) => e.seq > before && (e.kind === Kind.ToolCall || e.kind === Kind.ToolResult));
  const [entry, receipt] = events;
  expect(events).toHaveLength(2);
  if (entry?.kind !== Kind.ToolCall || receipt?.kind !== Kind.ToolResult) throw new Error('Missing tool receipt');
  const { callId } = entry.data;
  const native = await t.app.services.opencode.sessionMessages(source);
  const parts = native.flatMap((m) => m.parts.filter((p) => p.type === 'tool' && p.callID === callId));
  const allowed = role === DevelopmentRole.Build;
  const status = allowed ? 'completed' : 'error';
  expect(parts).toMatchObject([{ messageID: entry.messageId, tool: call.name, state: { status, input: call.args } }]);
  const tool = allowed && wrapped ? prefix + stage : call.name;
  expect(entry.data.tool).toBe(tool);
  if (wrapped) expect(entry.data.input).toEqual(allowed ? stageArgs : {});
  expect(receipt.messageId).toBe(entry.messageId);
  expect(receipt.data).toMatchObject({ callId, tool, status });
  if (!allowed) {
    for (const error of [receipt.data.error, feedback]) {
      expect(error).toContain(ErrorCode.McpToolNotAllowed);
      expect(error).not.toContain('inputSchema');
    }
  } else if (!wrapped) {
    expect(feedback).toContain('inputSchema');
    expect(JSON.parse(receipt.data.output ?? '')).toMatchObject({
      tools: [{ name: stage, inputSchema: { properties: { paths: expect.any(Object) } } }],
    });
  }
  return { source, receipt: receipt.data, feedback, turns: state.usage.turns };
}

it('@opencode 同会话切换 Build、Plan、只读再回到 Build，已知参数与目录都按当前角色授予暂存能力', async () => {
  const provider = compactionProvider();
  const t = await start(await provider.start());
  try {
    expect((await t.call(updateSettingsOp, { 'ai.defaultModel': 'fixture/inventory' })).status).toBe(200);
    const { project, main, a, b } = await threeCheckouts(t);
    const { id, workspace } = b;
    const cards = async () => (await t.call(listConfirmationsOp, { id })).body.items;
    let first: ReturnType<typeof session> | undefined;
    let approved = 0;
    for (const role of [DevelopmentRole.Build, DevelopmentRole.Plan, DevelopmentRole.Readonly, DevelopmentRole.Build]) {
      if (first) expect((await t.call(updateConversationOp, { id, agentId: role })).status).toBe(200);
      // 首次已暂存，后续三个角色对同一文件的同一份新内容和同一组有效参数重试。
      if (role === DevelopmentRole.Plan) await b.write('marker.txt', 'WB_RESTAGE\n');
      const before = await b.snapshot();
      expect(await b.git('show', ':marker.txt')).not.toBe(before.marker.trim());
      const action = await probeStage(t, provider, id, role, knownStage);
      first ??= action.source;
      expect(action.source).toEqual(first);
      expect(first.directory).toBe(b.directory);
      expect(await b.snapshot()).toEqual(before);
      if (role === DevelopmentRole.Build) {
        const pending = (await cards()).filter((c) => c.status === AssistantConfirmationStatus.Pending);
        expect(pending).toHaveLength(1);
        const [card] = pending;
        if (!card) throw new Error('Missing approval');
        expect(card.operationId).toBe(gitStageOp.id);
        expect(card.input).toEqual({
          id: project.id,
          ...stageArgs,
          checkout: { kind: GitCheckoutKind.Workspace, workspaceId: workspace.id },
        });
        expect(card.gitTarget).toMatchObject({
          projectId: project.id,
          workspaceId: workspace.id,
          head: b.initial.head,
          branch: b.initial.branch,
        });
        expect(JSON.parse(action.receipt.output ?? '')).toMatchObject({
          status: 'needs_confirmation',
          confirmation_id: card.id,
        });
        expect(action.feedback).toContain(card.id);
        const idle = waitForEvent(
          t.app.events,
          ServerEventType.AssistantUpdated,
          (c) => c.id === id && !c.busy && c.usage.turns > action.turns,
        );
        expect((await t.call(confirmAssistantCallOp, { id: card.id })).body.result).toMatchObject({ ok: true });
        expect((await idle).usage.latest?.status).toBe(AssistantTurnStatus.Completed);
        approved++;
        expect(await b.git('show', ':marker.txt')).toBe(before.marker.trim());
        expect(await b.git('diff', '--cached', '--name-only')).toBe('index.txt\nmarker.txt');
        expect(await b.git('show', ':index.txt')).toBe('WB_STAGED');
        expect(await b.git('ls-files', '--others', '--exclude-standard')).toBe('WB_ONLY.txt');
        expect(await b.snapshot()).toMatchObject({
          head: b.initial.head,
          branch: b.initial.branch,
          diff: '',
          marker: before.marker,
          untracked: before.untracked,
        });
      }
      const staged = await b.snapshot();
      expect((await probeStage(t, provider, id, role, describeStage)).source).toEqual(first);
      expect(await b.snapshot()).toEqual(staged);
      expect((await cards()).map((c) => c.status)).toEqual(Array(approved).fill(AssistantConfirmationStatus.Confirmed));
      expect(await main.snapshot()).toEqual(main.initial);
      expect(await a.snapshot()).toEqual(a.initial);
    }
  } finally {
    await t.close();
    await provider.close();
  }
});
