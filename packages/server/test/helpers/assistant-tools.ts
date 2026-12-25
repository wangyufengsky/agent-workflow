import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import {
  AssistantConfirmationStatus,
  AssistantPage,
  type AssistantPageRef,
  AssistantTurnStatus,
  assistantToolName,
  confirmAssistantCallOp,
  listConfirmationsOp,
  MCP_APP_CALL,
  MCP_APP_TOOLS,
  MCP_CALL_ARG,
  MCP_SESSION_ARG,
  type OperationContract,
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

/** 给隔离的用例发起真实用户回合。只取服务端绑定的会话调用，不能让专员或自动回传代答。 */
export async function runAssistantTurn(
  t: TestApp,
  id: string,
  step: FakeScript,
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
  return t.fake.toolCalls.slice(before).filter((c) => c.sessionId === sessionId);
}

async function run(t: TestApp, id: string, step: FakeScript, entry: string, turn: TestTurn = {}) {
  const calls = await runAssistantTurn(t, id, step, turn);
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

export async function pendingApprovals(t: TestApp, id: string) {
  const { body } = await t.call(listConfirmationsOp, { id });
  return body.items.filter((card) => card.status === AssistantConfirmationStatus.Pending);
}

/** 核对唯一待批操作与目标。将批准留给用例，便于先检查写入前状态和订阅后续事件。 */
export async function requestApproval<I extends z.ZodObject, O extends z.ZodType>(
  t: TestApp,
  id: string,
  operation: OperationContract<I, O>,
  input: z.input<I>,
  turn: TestTurn,
) {
  const call = await runDeferredTool(t, id, assistantToolName(operation.id), input, turn);
  assert.equal(call.isError, false, JSON.stringify(call.body));
  assert.equal(call.body.status, 'needs_confirmation');
  const cards = await pendingApprovals(t, id);
  assert.equal(cards.length, 1);
  const [card] = cards;
  assert.ok(card);
  assert.equal(card.id, call.body.confirmation_id);
  assert.equal(card.operationId, operation.id);
  assert.partialDeepStrictEqual(card.input, input);
  return async () => {
    const { body } = await t.call(confirmAssistantCallOp, { id: card.id });
    assert.ok(body.result?.ok, JSON.stringify(body.result));
    await t.fake.settled();
    return operation.output.parse(body.result.output);
  };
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
