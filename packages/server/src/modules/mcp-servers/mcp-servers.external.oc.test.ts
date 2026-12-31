import { once } from 'node:events';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import {
  AssistantPage,
  AssistantTurnStatus,
  abortAssistantOp,
  changeWorkspaceMcpOp,
  createManagedMcpServerOp,
  DEFAULT_OPENCODE_CONNECTION,
  DevelopmentRole,
  ExternalMcpTransport,
  getAssistantContextOp,
  getModelSlotsOp,
  OpencodeMode,
  openDevelopmentConversationOp,
  RuntimeStatus,
  ServerEventType,
  sendAssistantMessageOp,
  setOpencodeConnectionOp,
  testManagedMcpServerOp,
  trustDevelopmentProjectOp,
  updateSettingsOp,
  workspaceToolsOp,
} from '@aw/shared';
import { toolCost } from '@aw/shared/context';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { ErrorCode as McpErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { testCipher } from '../../../test/helpers/cipher.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { evidence, startProbe } from '../../../test/helpers/external-mcp.ts';
import { isolatedHome, startService } from '../../../test/helpers/local-opencode.ts';
import { addProject } from '../../../test/helpers/tasks.ts';
import '../../../test/setup/git-config.ts';

type Probe = Awaited<ReturnType<typeof startProbe>>;

async function prepare(t: TestApp, probe: Probe) {
  const { project } = await addProject(t);
  const invalid = await t.call(createManagedMcpServerOp, {
    name: 'unauthorized',
    transport: ExternalMcpTransport.Remote,
    url: probe.url,
    enabled: false,
  });
  expect((await t.call(testManagedMcpServerOp, { id: invalid.body.id })).status).toBe(502);
  const { body: server } = await t.call(createManagedMcpServerOp, {
    name: 'atlas',
    transport: ExternalMcpTransport.Remote,
    url: probe.url,
    headers: probe.headers,
  });
  expect(server.hasHeaderSecrets).toBe(true);
  const verified = await t.call(testManagedMcpServerOp, { id: server.id });
  expect(verified.status).toBe(200);
  expect(verified.body.tools.map((tool) => tool.name)).toEqual(['read', 'wait']);
  expect((await t.call(updateSettingsOp, { 'network.offline': true, 'ai.contextEngine': true })).status).toBe(200);
  await t.app.start(t.port);
  const projectId = project.id;
  expect((await t.call(trustDevelopmentProjectOp, { projectId, trusted: true })).status).toBe(204);
  const open = async () =>
    (
      await t.call(openDevelopmentConversationOp, {
        projectId,
        kind: 'direct',
        agentId: DevelopmentRole.Build,
        modelPreference: { model: 'fixture/sample', variant: null },
      })
    ).body.id;
  const a = await open();
  const b = await open();
  const tools = await t.call(workspaceToolsOp, { id: a });
  expect(tools.body.shared.map((c) => c.id)).toContain(b);
  expect(JSON.stringify(tools.body).includes(probe.token)).toBe(false);
  return { a, b };
}

async function send(t: TestApp, id: string, text: string) {
  const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
  expect(
    (await t.call(sendAssistantMessageOp, { id, text, context: { page: AssistantPage.Home, params: {} } })).status,
  ).toBe(200);
  return (await idle).usage.latest?.status;
}

async function observe(t: TestApp, probe: Probe, id: string, stage: string, enabled: boolean) {
  const start = probe.model.turns.length;
  expect(await send(t, id, 'CALL atlas_read')).toBe(AssistantTurnStatus.Completed);
  const turns = probe.model.turns.slice(start);
  const context = await t.call(getAssistantContextOp, { id });
  expect(context.status).toBe(200);
  const budget = context.body.budget;
  if (!budget?.toolSizes) throw new Error('Missing context tool budget');
  const { externalTokens, toolSizes, bytesPerToken } = budget;
  console.info('external MCP', stage, JSON.stringify({ turns, externalTokens, bytesPerToken }));
  for (const turn of turns) {
    expect(toolSizes.externalToolBytes).toBe(turn.external);
    expect(toolCost(toolSizes, bytesPerToken).knownBytes).toBe(turn.total);
    // 两个非空定义数组拼在一起时，去掉一对方括号并增加一个逗号。
    const local = turn.total - (turn.external > 0 ? turn.external - 1 : 0);
    expect(externalTokens).toBe(Math.ceil(turn.total / bytesPerToken) - Math.ceil(local / bytesPerToken));
  }
  expect(turns[0]?.names).toEqual(enabled ? ['atlas_read', 'atlas_wait'] : []);
  expect(turns).toHaveLength(enabled ? 2 : 1);
  if (enabled) {
    expect(turns[1]).toMatchObject({ text: true, body: true, image: true });
    expect(turns[0]?.external).toBeGreaterThan(0);
    expect(turns[0]?.external).toBe(turns[1]?.external);
  }
}

async function cancelledAtServer(signal: AbortSignal) {
  if (!signal.aborted) await once(signal, 'abort', { signal: AbortSignal.timeout(10_000) });
  expect(signal.aborted).toBe(true);
}

async function compareSession(t: TestApp, probe: Probe, id: string) {
  const { directory, sessionId } = t.app.services.assistant.contextSource(id);
  if (!sessionId) throw new Error('Missing session');
  const history = await t.app.services.opencode.sessionMessages({ directory, sessionId });
  const part = history.flatMap((m) => m.parts).find((p) => p.type === 'tool' && p.tool === 'atlas_read');
  if (part?.type !== 'tool' || part.state.status !== 'completed') throw new Error('Missing native tool result');
  const attachments = part.state.attachments ?? [];
  console.info(
    'native result',
    JSON.stringify({
      mimes: attachments.map((f) => f.mime),
      body: part.state.output.includes('BODY_A'),
      structured: JSON.stringify(part.state).includes('STRUCTURED_A'),
    }),
  );
  expect(part.state.output).toContain('RESULT_A');
  expect(part.state.output).toContain('BODY_A');
  expect(attachments.map((f) => f.mime)).toContain('image/png');
  expect(attachments[0]).toMatchObject({ sessionID: sessionId, messageID: part.messageID });
  const client = new Client({ name: 'fixture-delayed', version: '1' });
  const transport: Omit<Transport, 'sessionId'> = new StreamableHTTPClientTransport(new URL(probe.url), {
    requestInit: { headers: probe.headers },
  });
  try {
    await client.connect(transport);
    expect((await client.listTools()).tools.map((tool) => tool.name)).toContain('read');
    const progress: number[] = [];
    const result = await client.callTool({ name: 'read', arguments: {} }, undefined, {
      onprogress: (event) => progress.push(event.progress),
    });
    expect(progress).toEqual([1]);
    expect(result).toMatchObject(evidence);
    expect(probe.mcp.calls[0]?.connection).not.toEqual(probe.mcp.calls[1]?.connection);
    const held = probe.mcp.pending();
    const stop = new AbortController();
    const pending = client.callTool({ name: 'wait', arguments: {} }, undefined, {
      signal: stop.signal,
      onprogress: () => stop.abort(),
    });
    await expect(pending).rejects.toMatchObject({
      code: McpErrorCode.RequestTimeout,
      message: expect.stringContaining('AbortError'),
    });
    await cancelledAtServer(await held);
  } finally {
    await client.close();
  }
}

it.each([OpencodeMode.Managed, OpencodeMode.External])(
  '@opencode %s 外部 MCP 按会话显示，原生进度、媒体、取消和重连独立于按需检查',
  async (mode) => {
    const probe = await startProbe();
    const home = await realpath(probe.env.OPENCODE_TEST_HOME);
    const env = isolatedHome(probe.env, home);
    if (mode === OpencodeMode.External) {
      const file = probe.env.OPENCODE_CONFIG;
      const config = JSON.parse(await readFile(file, 'utf8'));
      config.mcp = { original: { type: 'remote', url: probe.url, enabled: false } };
      await writeFile(file, JSON.stringify(config));
    }
    const service = mode === OpencodeMode.External ? await startService(env, home) : undefined;
    const t = await createTestApp({
      realOpencode: true,
      env,
      cipher: testCipher,
      ...(service && { configEnv: { AW_DESKTOP_EXECUTABLE: process.execPath } }),
    });
    try {
      if (service)
        expect(
          (
            await t.call(setOpencodeConnectionOp, {
              ...DEFAULT_OPENCODE_CONNECTION,
              mode,
              port: service.port,
              autoLaunch: false,
            })
          ).status,
        ).toBe(200);
      const { a, b } = await prepare(t, probe);
      if (service) {
        const original = async () =>
          (await t.call(workspaceToolsOp, { id: a })).body.servers.find((server) => server.name === 'original');
        expect(await original()).toMatchObject({ hostControlled: true, status: 'disabled' });
        for (const action of ['connect', 'disconnect', 'reconnect'] as const) {
          expect((await t.call(changeWorkspaceMcpOp, { id: a, name: 'original', action })).status).toBe(409);
        }
        expect(await original()).toMatchObject({ status: 'disabled' });
      }
      if (service)
        expect(await t.app.services.runtime.snapshot()).toMatchObject({
          status: RuntimeStatus.Ready,
          external: true,
          url: service.address,
        });
      const change = async (action: 'inspect' | 'enable' | 'disable' | 'disconnect' | 'connect') => {
        const response = await t.call(changeWorkspaceMcpOp, { id: a, name: 'atlas', action });
        expect(response.status).toBe(200);
        return response.body.servers.find((s) => s.name === 'atlas');
      };
      expect(await change('inspect')).toMatchObject({ enabled: false, status: 'connected', tools: ['read', 'wait'] });
      expect(await change('enable')).toMatchObject({ enabled: true });
      await observe(t, probe, b, 'ungranted', false);
      await observe(t, probe, a, 'enabled', true);
      expect(probe.mcp.calls).toHaveLength(1);
      await compareSession(t, probe, a);
      const held = probe.mcp.pending();
      const pending = send(t, a, 'CALL atlas_wait');
      const signal = await Promise.race([
        held,
        pending.then(() => {
          throw new Error('No pending MCP call');
        }),
      ]);
      expect((await t.call(abortAssistantOp, { id: a })).status).toBe(200);
      expect(await pending).toBe(AssistantTurnStatus.Aborted);
      await cancelledAtServer(signal);
      expect((await t.call(getModelSlotsOp, {})).body.inUse).toBe(0);
      expect(await change('disconnect')).toMatchObject({ status: 'disabled' });
      await observe(t, probe, a, 'disconnected', false);
      expect(await change('connect')).toMatchObject({ status: 'connected' });
      await observe(t, probe, a, 'reconnected', true);
      expect(await change('disable')).toMatchObject({ enabled: false, status: 'connected' });
      await observe(t, probe, a, 'withdrawn', false);
      console.info('external calls', JSON.stringify(probe.mcp.calls));
      expect(probe.mcp.calls.map((c) => c.name)).toEqual(['read', 'read', 'wait', 'wait', 'read']);
      expect(probe.mcp.calls.every((c) => c.progress)).toBe(true);
      expect(probe.mcp.calls[0]?.connection).toBe(probe.mcp.calls[3]?.connection);
      expect(probe.mcp.calls[0]?.connection).not.toBe(probe.mcp.calls[4]?.connection);
      expect(probe.model.exposed()).toBe(false);
      expect(probe.errors).toHaveLength(0);
    } finally {
      probe.mcp.release.resolve();
      await t.close();
      await service?.stop();
      await probe.close();
    }
  },
);
