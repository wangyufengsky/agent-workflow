import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import {
  AssistantPage,
  type AssistantPageRef,
  AssistantTurnStatus,
  MCP_APP_CALL,
  MCP_APP_TOOLS,
  MCP_CALL_ARG,
  MCP_SESSION_ARG,
  ServerEventType,
  sendAssistantMessageOp,
} from '@aw/shared';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { ToolSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { type FakeScript, script } from '../fakes/fake-opencode.ts';
import type { TestApp } from './app.ts';
import { waitForEvent } from './events.ts';
import { callTool, type ToolOutcome } from './mcp.ts';

type TestTurn = { text?: string; context?: AssistantPageRef };

/** 给隔离的用例发起真实用户回合。按服务端绑定的会话取唯一一次调用，不能让专员或自动回传代答。 */
async function run(
  t: TestApp,
  id: string,
  step: FakeScript,
  entry: string,
  { text = '执行本轮指定操作', context = { page: AssistantPage.Home, params: {} } }: TestTurn = {},
) {
  const { assistant } = t.app.services;
  const idle = () => waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
  if (assistant.get(id).busy) await idle();
  const before = t.fake.toolCalls.length;
  t.fake.enqueue(step, { directory: assistant.runDirectory(id) });
  const [done] = await Promise.all([
    idle(),
    t.call(sendAssistantMessageOp, { id, text, context }).then((response) => assert.equal(response.status, 200)),
  ]);
  assert.equal(done.usage.latest?.source, 'user');
  assert.equal(done.usage.latest.status, AssistantTurnStatus.Completed);
  const { sessionId } = assistant.contextSource(id);
  assert.ok(sessionId);
  const calls = t.fake.toolCalls.slice(before).filter((c) => c.sessionId === sessionId);
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.ok(call && call.name === entry);
  return call;
}

export async function runDeferredTool(
  t: TestApp,
  id: string,
  name: string,
  args: Record<string, unknown> = {},
  turn: TestTurn = {},
): Promise<ToolOutcome> {
  const call = await run(t, id, script().callDeferredTool(name, args), MCP_APP_CALL, turn);
  assert.equal(call.requestedName, name);
  return { isError: call.isError, body: z.record(z.string(), z.unknown()).parse(call.result) };
}

export async function describeTool(t: TestApp, id: string, name: string) {
  const call = await run(
    t,
    id,
    script().callAppTool(MCP_APP_TOOLS, { action: 'describe', query: name }),
    MCP_APP_TOOLS,
  );
  assert.equal(call.isError, false, name);
  const { tools } = z.object({ tools: z.array(ToolSchema) }).parse(call.result);
  const [found] = tools;
  assert.ok(tools.length === 1 && found?.name === name, name);
  return found;
}

/** 由用例显式持有的在途回合。只注入桥接协议字段，校验与权限裁剪仍由 MCP 执行。 */
export function deferredCall(sessionId: string, name: string, args: Record<string, unknown> = {}) {
  return { name: MCP_APP_CALL, arguments: { name, args, [MCP_SESSION_ARG]: sessionId, [MCP_CALL_ARG]: randomUUID() } };
}

export function callDeferredTool(mcp: Client, sessionId: string, name: string, args: Record<string, unknown> = {}) {
  const request = deferredCall(sessionId, name, args);
  return callTool(mcp, request.name, request.arguments);
}
