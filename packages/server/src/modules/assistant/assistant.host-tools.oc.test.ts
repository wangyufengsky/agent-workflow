import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AssistantTurnStatus,
  abortAssistantOp,
  CONTEXT_MANAGER_ROLE_KEY,
  changeHostSelectionOp,
  changeWorkspaceMcpOp,
  createConversationOp,
  PermissionDecision as Decision,
  DevelopmentRole,
  getAssistantContextOp,
  HostSelectionKind as Kind,
  MCP_ASSISTANT_TOOL_PREFIX,
  openDevelopmentConversationOp,
  PermissionMode,
  Platform,
  replyAssistantPermissionOp,
  ServerEventType,
  sendAssistantMessageOp,
  setConversationPermissionModeOp,
  trustDevelopmentProjectOp,
  updateConversationOp,
  updateRoleOp,
  updateSettingsOp,
  workspaceToolsOp,
} from '@aw/shared';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { TestApp } from '../../../test/helpers/app.ts';
import { compactionProvider, handoff, type Request, text } from '../../../test/helpers/compaction-provider.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { startProbe } from '../../../test/helpers/external-mcp.ts';
import { createScriptedApp } from '../../../test/helpers/local-opencode.ts';
import { addProject } from '../../../test/helpers/tasks.ts';
import { host as platform } from '../../core/platform.ts';
import '../../../test/setup/git-config.ts';

const names = (request: Request) =>
  z
    .array(z.object({ function: z.object({ name: z.string() }) }))
    .parse(request.tools)
    .map((t) => t.function.name);
const plugin = (label: string, name: string) => `export default {id:'${label}',server:async()=>({
  tool:{${name}:{description:'${label} helper',args:{},execute:async()=>'ECHO_RESULT'}},
  'chat.headers':async(_,out)=>{out.headers['x-check']=(out.headers['x-check']??'')+'${label}'},
  'experimental.chat.system.transform':async(_,out)=>{out.system.push('SYSTEM_${label}')},
  'tool.execute.after':async(input,out)=>{if(input.tool==='hostecho')out.output+=' AFTER_${label}'}
})}`;

async function turn(
  t: TestApp,
  provider: ReturnType<typeof compactionProvider>,
  id: string,
  tool?: string,
  decision?: Decision,
) {
  const offset = provider.requests.length;
  if (tool) provider.inventory.push({ name: tool, args: {} });
  const pending = new Map<string, Promise<number>>();
  const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
  const off = t.app.events.subscribe((event) => {
    if (event.type !== ServerEventType.AssistantUpdated || event.data.id !== id) return;
    for (const p of event.data.pendingPermissions) {
      if (pending.has(p.permissionId)) continue;
      pending.set(
        p.permissionId,
        t
          .call(replyAssistantPermissionOp, { id, permissionId: p.permissionId, reply: decision ?? Decision.Reject })
          .then((r) => r.status),
      );
    }
  });
  try {
    const sent = await t.call(sendAssistantMessageOp, {
      id,
      text: 'Check the ticket',
      context: { page: 'home', params: {} },
    });
    expect(sent.status).toBe(200);
    const state = await idle;
    expect(await Promise.all(pending.values())).toEqual(decision ? [200] : []);
    if (decision !== Decision.Reject) expect(state.usage.latest?.status).toBe(AssistantTurnStatus.Completed);
    const requests = provider.requests.slice(offset).filter((r) => r.tools.length);
    const first = requests[0];
    if (!first) throw new Error('No model request');
    const tools = names(first);
    if (tool) expect(tools).toContain(tool);
    return { tools, requests, first };
  } finally {
    off();
  }
}
async function open(t: TestApp, projectId: string) {
  const result = await t.call(openDevelopmentConversationOp, {
    projectId,
    kind: 'direct',
    agentId: DevelopmentRole.Build,
  });
  expect(result.status).toBe(201);
  return result.body.id;
}

it('@opencode T01/T02/T08 用户和项目插件按实际受信任目录生效，插件结果只经过一次钩子', async () => {
  const headers: unknown[] = [];
  const provider = compactionProvider(async (req, request) => {
    if (request.tools.length) headers.push(req.headers['x-check']);
  });
  const env = await provider.start();
  const plugins = join(env.OPENCODE_TEST_HOME, '.opencode', 'plugins');
  await mkdir(plugins, { recursive: true });
  await writeFile(join(plugins, 'user.js'), plugin('USER', 'hostecho'));
  let t = await createScriptedApp(env.OPENCODE_CONFIG);
  try {
    await t.call(updateSettingsOp, { 'ai.defaultModel': 'fixture/inventory' });
    const { project, repo } = await addProject(t, {
      files: { '.opencode/plugins/project.js': plugin('PROJECT', 'projectecho') },
    });
    const projectId = project.id;
    for (const input of [{}, { projectId }]) {
      const {
        body: { id },
      } = await t.call(createConversationOp, input);
      const { tools, first } = await turn(t, provider, id);
      expect(tools).toContain('hostecho');
      expect(tools).not.toContain('projectecho');
      expect(text(first)).not.toContain('SYSTEM_PROJECT');
      expect(headers.at(-1)).toBe('USER');
    }
    const untrusted = await t.call(openDevelopmentConversationOp, {
      projectId,
      kind: 'direct',
      agentId: DevelopmentRole.Build,
    });
    expect(untrusted.status).toBe(201);
    expect((await t.call(workspaceToolsOp, { id: untrusted.body.id })).status).toBe(409);
    expect((await t.call(trustDevelopmentProjectOp, { projectId, trusted: true })).status).toBe(204);
    const id = await open(t, projectId);
    const selected = await t.call(changeHostSelectionOp, {
      id,
      name: 'hostecho',
      kind: Kind.PluginTool,
      enabled: true,
    });
    expect(selected.body.hostTools).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'hostecho', available: true, selected: true }),
        expect.objectContaining({ name: 'projectecho', available: true, selected: false }),
      ]),
    );
    const { tools, requests, first } = await turn(t, provider, id, 'hostecho');
    expect(tools).not.toContain('projectecho');
    expect(requests).toHaveLength(2);
    const order = headers.at(-1);
    expect(order).toBe('PROJECTUSER');
    for (const label of ['USER', 'PROJECT']) {
      expect(text(first).split('SYSTEM_' + label)).toHaveLength(2);
      expect(text(requests[1] ?? first).split('AFTER_' + label)).toHaveLength(2);
    }
    expect(text(requests[1] ?? first)).toContain('ECHO_RESULT');
    const { runtime } = t.app.services;
    const snapshot = await runtime.snapshot();
    if ('external' in snapshot && snapshot.external) {
      const sdk = runtime.sdk();
      const directory = repo.path;
      const { data: native } = await sdk.session.create({ directory, title: 'original' }, { throwOnError: true });
      await sdk.session.prompt(
        {
          sessionID: native.id,
          directory,
          agent: 'build',
          model: { providerID: 'fixture', modelID: 'inventory' },
          parts: [{ type: 'text', text: 'original' }],
        },
        { throwOnError: true },
      );
      const original = provider.requests.findLast((r) => r.tools.length);
      if (!original) throw new Error('Missing independent request');
      expect(text(original)).toContain('original');
      expect(headers.at(-1)).toBe(order);
      expect(names(original)).toContain('projectecho');
      expect(JSON.stringify(original)).not.toContain(MCP_ASSISTANT_TOOL_PREFIX);
    }
    // 重启真实服务使本地插件更新生效，同一工具 ID 的选择无需重做。
    const { dataDir } = t;
    await t.close();
    await writeFile(join(plugins, 'user.js'), plugin('USER', 'hostecho').replace('USER helper', 'UPDATED_HELPER'));
    t = await createScriptedApp(env.OPENCODE_CONFIG, { dataDir });
    const changed = (await t.call(workspaceToolsOp, { id })).body.hostTools.find((tool) => tool.name === 'hostecho');
    expect(changed).toMatchObject({ selected: true, available: true, description: 'UPDATED_HELPER' });
    for (const requested of ['fixture/desktop', 'fixture/inventory']) {
      expect(
        (await t.call(updateConversationOp, { id, modelPreference: { model: requested, variant: null } })).status,
      ).toBe(200);
      const next = await turn(t, provider, id);
      expect(next.first.model).toBe(requested.split('/')[1]);
      expect(next.tools).toContain('hostecho');
      expect(JSON.stringify(next.first.tools)).toContain('UPDATED_HELPER');
    }
  } finally {
    await t.close();
    await provider.close();
  }
});

it('@opencode T03–T07/T11 动态 MCP 按对话可见，审批、断线、重启、媒体和取消沿用同一原生连接', async () => {
  const probe = await startProbe();
  const provider = compactionProvider();
  const env = await provider.start({ vision: true });
  const file = env.OPENCODE_CONFIG;
  const config = z.record(z.string(), z.unknown()).parse(JSON.parse(await readFile(file, 'utf8')));
  config.permission = { approved_read: 'allow', approved_wait: 'deny', 'dem*_wait': 'deny' };
  await writeFile(file, JSON.stringify(config));
  let t = await createScriptedApp(file);
  try {
    await t.call(updateSettingsOp, { 'ai.defaultModel': 'fixture/inventory', 'ai.contextEngine': true });
    const { project, repo } = await addProject(t);
    const directory = repo.path;
    const a = await open(t, project.id);
    const b = await open(t, project.id);
    const options = { throwOnError: true } as const;
    const register = async (name: string) => {
      await t.app.services.runtime
        .sdk()
        .mcp.add(
          { directory, name, config: { type: 'remote', url: probe.url, headers: probe.headers, oauth: false } },
          options,
        );
    };
    const choose = async (name: string, enabled = true) => {
      const response = await t.call(changeHostSelectionOp, { id: a, name, kind: Kind.DynamicMcp, enabled });
      expect(response.status).toBe(200);
      return response.body.servers.find((s) => s.name === name);
    };
    await register('dynamic');
    expect(await choose('dynamic')).toMatchObject({
      source: 'runtime',
      hostControlled: true,
      available: true,
      selected: true,
    });
    expect((await t.call(changeWorkspaceMcpOp, { id: a, name: 'dynamic', action: 'inspect' })).status).toBe(409);
    const read = 'dynamic_read';
    const ask = (decision?: Decision) => turn(t, provider, a, read, decision);
    // 同目录双对话同时提交。只按每条实际发言分辨模型请求，不假定获取写入锁的顺序。
    const start = provider.requests.length;
    await Promise.all(
      [a, b].map(async (id) => {
        const done = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
        expect(
          (await t.call(sendAssistantMessageOp, { id, text: 'CHECK_' + id, context: { page: 'home', params: {} } }))
            .status,
        ).toBe(200);
        expect((await done).usage.latest?.status).toBe(AssistantTurnStatus.Completed);
      }),
    );
    for (const id of [a, b]) {
      const check = provider.requests.slice(start).filter((r) => r.tools.length && text(r).includes('CHECK_' + id));
      expect(check.map((r) => names(r).includes(read))).toEqual([id === a]);
    }
    await t.call(setConversationPermissionModeOp, { id: a, permissionMode: PermissionMode.Ask });
    await ask(Decision.Reject);
    expect(probe.mcp.calls).toHaveLength(0);
    const onceResult = await ask(Decision.Once);
    expect(onceResult.requests).toHaveLength(2);
    expect(text(onceResult.requests[1] ?? onceResult.first)).toContain('RESULT_A');
    expect((await t.call(getAssistantContextOp, { id: a })).body.budget?.toolSizes?.externalToolBytes).toBeUndefined();
    await ask(Decision.Always);
    await ask();
    await turn(t, provider, a, 'dynamic_wait', Decision.Reject);
    expect(probe.mcp.calls.map((c) => c.name)).toEqual(['read', 'read', 'read']);
    const { sessionId } = t.app.services.assistant.contextSource(a);
    if (!sessionId) throw new Error('Missing session');
    const history = await t.app.services.opencode.sessionMessages({ directory, sessionId });
    expect(history.flatMap((m) => m.parts)).toContainEqual(
      expect.objectContaining({
        type: 'tool',
        tool: read,
        state: expect.objectContaining({
          status: 'completed',
          output: expect.stringContaining('BODY_A'),
          attachments: expect.arrayContaining([expect.objectContaining({ sessionID: sessionId, mime: 'image/png' })]),
        }),
      }),
    );
    await t.call(setConversationPermissionModeOp, { id: a, permissionMode: PermissionMode.Assisted });
    await ask(Decision.Once);
    await t.call(setConversationPermissionModeOp, { id: a, permissionMode: PermissionMode.Full });
    await ask();
    expect(probe.mcp.calls).toHaveLength(5);
    const held = probe.mcp.pending();
    provider.inventory.push({ name: 'dynamic_wait', args: {} });
    const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === a && !c.busy);
    expect(
      (await t.call(sendAssistantMessageOp, { id: a, text: 'wait', context: { page: 'home', params: {} } })).status,
    ).toBe(200);
    const signal = await held;
    expect((await t.call(abortAssistantOp, { id: a })).status).toBe(200);
    expect((await idle).usage.latest?.status).toBe(AssistantTurnStatus.Aborted);
    if (!signal.aborted) await once(signal, 'abort', { signal: AbortSignal.timeout(10000) });
    expect(signal.aborted).toBe(true);
    expect(new Set(probe.mcp.calls.map((c) => c.connection)).size).toBe(1);
    expect(probe.mcp.calls.every((c) => c.progress)).toBe(true);
    await t.call(setConversationPermissionModeOp, { id: a, permissionMode: PermissionMode.Ask });
    await register('approved');
    await choose('approved');
    const approved = await turn(t, provider, a, 'approved_read');
    expect(approved.tools).not.toContain('approved_wait');
    expect(probe.mcp.calls).toHaveLength(7);
    for (const name of ['demo.bee', 'gamma two', 'UpperCase']) {
      await register(name);
      await choose(name);
    }
    const converted = (await turn(t, provider, a)).tools;
    expect(converted).toEqual(
      expect.arrayContaining(['demo_bee_read', 'gamma_two_read', 'UpperCase_read', 'gamma_two_wait']),
    );
    expect(converted).not.toContain('demo_bee_wait');
    await register('uppercase');
    const { tools: caseSensitive } = await turn(t, provider, a);
    expect(caseSensitive.includes('UpperCase_read')).toBe(platform.os !== Platform.Win32);
    expect(caseSensitive).not.toContain('uppercase_read');
    await t.app.services.runtime.sdk().mcp.disconnect({ directory, name: 'dynamic' }, options);
    expect((await turn(t, provider, a)).tools).not.toContain(read);
    await register('dynamic');
    expect((await turn(t, provider, a)).tools).toContain(read);
    const { dataDir } = t;
    await t.close();
    t = await createScriptedApp(file, { dataDir });
    await register('dynamic');
    await ask(Decision.Once);
    expect(t.app.services.assistant.contextSource(a).sessionId).toBe(sessionId);
    expect((await turn(t, provider, b)).tools).not.toContain(read);
    for (const agentId of [DevelopmentRole.Plan, DevelopmentRole.Readonly, DevelopmentRole.Build]) {
      expect((await t.call(updateConversationOp, { id: a, agentId })).status).toBe(200);
      expect((await turn(t, provider, a)).tools.includes(read)).toBe(agentId === DevelopmentRole.Build);
    }
    await choose('dynamic', false);
    expect((await turn(t, provider, a)).tools).not.toContain(read);
    expect(probe.errors).toEqual([]);
    expect(JSON.stringify(t.logs)).not.toContain(probe.token);
  } finally {
    probe.mcp.release.resolve();
    await t.close();
    await provider.close();
    await probe.close();
  }
});

it('@opencode T09 配置与运行时同名切换，真实服务重启后新类型不继承另一类选择', async () => {
  const probe = await startProbe();
  const provider = compactionProvider();
  const env = await provider.start({ vision: true });
  let t = await createScriptedApp(env.OPENCODE_CONFIG);
  try {
    const name = 'atlas';
    const server = { type: 'remote', url: probe.url, headers: probe.headers, oauth: false } as const;
    const { project, repo } = await addProject(t, { files: { 'opencode.json': '{}' } });
    const directory = repo.path;
    await t.call(updateSettingsOp, { 'ai.defaultModel': 'fixture/inventory' });
    expect((await t.call(trustDevelopmentProjectOp, { projectId: project.id, trusted: true })).status).toBe(204);
    const id = await open(t, project.id);
    const register = () =>
      t.app.services.runtime.sdk().mcp.add({ directory, name, config: server }, { throwOnError: true });
    const select = () => t.call(changeHostSelectionOp, { id, kind: Kind.DynamicMcp, name, enabled: true });
    const restart = async (config: Record<string, unknown>) => {
      const { dataDir } = t;
      await t.close();
      await writeFile(join(directory, 'opencode.json'), JSON.stringify(config));
      t = await createScriptedApp(env.OPENCODE_CONFIG, { dataDir });
    };
    const state = async () => (await t.call(workspaceToolsOp, { id })).body.servers.find((item) => item.name === name);
    await register();
    expect((await select()).status).toBe(200);
    expect((await turn(t, provider, id)).tools).toContain('atlas_read');
    await restart({ mcp: { atlas: server } });
    expect(await state()).toMatchObject({ source: 'workspace', previousKind: Kind.DynamicMcp, enabled: false });
    expect((await turn(t, provider, id)).tools).not.toContain('atlas_read');
    expect((await select()).status).toBe(409);
    expect((await t.call(changeWorkspaceMcpOp, { id, name, action: 'enable' })).status).toBe(200);
    expect(await state()).toMatchObject({ enabled: true, selected: true });
    await turn(t, provider, id, 'atlas_read');
    expect(probe.mcp.calls).toHaveLength(1);
    await restart({});
    await register();
    expect(await state()).toMatchObject({ source: 'runtime', previousKind: 'static', enabled: false });
    expect((await turn(t, provider, id)).tools).not.toContain('atlas_read');
    expect((await select()).status).toBe(200);
    await t.call(setConversationPermissionModeOp, { id, permissionMode: PermissionMode.Ask });
    await turn(t, provider, id, 'atlas_read', Decision.Once);
    expect(probe.mcp.calls).toHaveLength(2);
    expect(probe.errors).toEqual([]);
    expect(JSON.stringify(t.logs)).not.toContain(probe.token);
  } finally {
    await t.close();
    await provider.close();
    await probe.close();
  }
});

it('@opencode T11 原生压缩期间撤权，交接后的请求不再带旧工具，也不捎带刚启用的服务', async () => {
  const summarizing = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const probe = await startProbe();
  const provider = compactionProvider(async (_, request) => {
    if (request.model === 'overflow' && !request.tools.length) {
      summarizing.resolve();
      await resume.promise;
    }
  });
  const t = await createScriptedApp((await provider.start()).OPENCODE_CONFIG);
  try {
    await t.call(updateSettingsOp, { 'ai.defaultModel': 'fixture/overflow', 'ai.contextEngine': true });
    const manager = t.app.services.roles.getByKey(CONTEXT_MANAGER_ROLE_KEY);
    expect((await t.call(updateRoleOp, { id: manager.id, model: 'fixture/manager' })).status).toBe(200);
    const { project, repo } = await addProject(t);
    const id = await open(t, project.id);
    const sdk = t.app.services.runtime.sdk();
    const config = { type: 'remote', url: probe.url, headers: probe.headers, oauth: false } as const;
    for (const name of ['old', 'next'])
      await sdk.mcp.add({ directory: repo.path, name, config }, { throwOnError: true });
    const choose = (name: string, enabled: boolean) =>
      t.call(changeHostSelectionOp, { id, kind: Kind.DynamicMcp, name, enabled });
    expect((await choose('old', true)).status).toBe(200);
    const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy, 30000);
    expect(
      (
        await t.call(sendAssistantMessageOp, {
          id,
          text: '归档证据'.repeat(2250),
          context: { page: 'home', params: {} },
        })
      ).status,
    ).toBe(200);
    expect(await Promise.race([summarizing.promise.then(() => true), idle.then(() => false)])).toBe(true);
    expect((await choose('old', false)).status).toBe(200);
    expect((await choose('next', true)).status).toBe(200);
    resume.resolve();
    expect((await idle).usage.latest?.status).toBe(AssistantTurnStatus.Completed);
    const sent = provider.requests.filter((r) => r.model === 'overflow' && r.tools.length);
    expect(sent).toHaveLength(2);
    expect(sent.map((r) => names(r).filter((n) => n === 'old_read' || n === 'next_read'))).toEqual([['old_read'], []]);
    expect(sent.map(text)[1]).toContain(handoff);
    expect(probe.mcp.calls).toHaveLength(0);
  } finally {
    resume.resolve();
    await t.close();
    await provider.close();
    await probe.close();
  }
});

it('@opencode T08 未指定模型时按宿主默认及会话实际模型查询插件，保持自动选模', async () => {
  const provider = compactionProvider();
  const env = await provider.start();
  const plugins = join(env.OPENCODE_TEST_HOME, '.opencode', 'plugins');
  await mkdir(plugins, { recursive: true });
  await writeFile(join(plugins, 'user.js'), plugin('USER', 'hostecho'));
  const t = await createScriptedApp(env.OPENCODE_CONFIG);
  try {
    const { project, repo } = await addProject(t);
    const directory = repo.path;
    const sdk = t.app.services.runtime.sdk();
    const options = { throwOnError: true } as const;
    const stateDir = join(env.OPENCODE_TEST_HOME, 'STATE', 'opencode');
    const { data: models } = await sdk.config.providers({ directory }, options);
    const fallback = models.default.fixture;
    expect(fallback).toBeDefined();
    const inspect = vi.spyOn(t.app.services.opencode, 'nativeTools');
    const verify = async (expected: string | undefined) => {
      const id = await open(t, project.id);
      const available = await t.call(workspaceToolsOp, { id });
      expect(available.body.hostTools.find((item) => item.name === 'hostecho')).toMatchObject({ available: true });
      expect(inspect).toHaveBeenLastCalledWith(directory, { providerId: 'fixture', modelId: expected });
      expect(
        (await t.call(changeHostSelectionOp, { id, kind: Kind.PluginTool, name: 'hostecho', enabled: true })).status,
      ).toBe(200);
      const result = await turn(t, provider, id);
      expect(result.first.model).toBe(expected);
      expect(result.tools).toContain('hostecho');
      expect(t.app.services.assistant.get(id).modelPreference).toBeNull();
      return id;
    };
    await verify(fallback);
    const recent = fallback === 'inventory' ? 'desktop' : 'inventory';
    await mkdir(stateDir, { recursive: true });
    await writeFile(
      join(stateDir, 'model.json'),
      JSON.stringify({ recent: [{ providerID: 'fixture', modelID: recent }] }),
    );
    const id = await verify(recent);
    const other = recent === 'inventory' ? 'desktop' : 'inventory';
    await t.call(updateConversationOp, { id, modelPreference: { model: 'fixture/' + other, variant: null } });
    expect((await turn(t, provider, id)).first.model).toBe(other);
    expect((await t.call(updateConversationOp, { id, modelPreference: null })).status).toBe(200);
    expect(t.app.services.assistant.get(id).modelPreference).toBeNull();
    inspect.mockClear();
    expect((await t.call(workspaceToolsOp, { id })).status).toBe(200);
    expect(inspect).toHaveBeenLastCalledWith(directory, { providerId: 'fixture', modelId: other });
    inspect.mockClear();
    const continued = await turn(t, provider, id);
    expect(continued.first.model).toBe(other);
    expect(continued.tools).toContain('hostecho');
    expect(inspect).toHaveBeenLastCalledWith(directory, { providerId: 'fixture', modelId: other });
  } finally {
    await t.close();
    await provider.close();
  }
});
