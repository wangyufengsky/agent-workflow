import { strict as assert } from 'node:assert';
import {
  AssistantToolName,
  assistantToolName,
  ErrorCode,
  TranscriptEntryKind as Kind,
  listAssistantFilesOp,
  OPERATION_CONTRACTS,
  MCP_ASSISTANT_TOOL_PREFIX as prefix,
  type TranscriptEntry,
} from '@aw/shared';
import type { Observation } from './unified-observation.ts';
import { errorCode, transcript, unexpectedWrites } from './unified-usage.ts';

const known = new Set<string>([
  ...Object.values(AssistantToolName),
  ...OPERATION_CONTRACTS.map((op) => assistantToolName(op.id)),
  'app_call',
  'app_tools',
  'write',
  'edit',
  'apply_patch',
  'read',
  'bash',
]);
const label = (name: string) => (known.has(name) ? name : 'other');
const short = (tool: string) => (tool.startsWith(prefix) ? tool.slice(prefix.length) : tool);
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

type NativeCall = {
  tool: string;
  messageID: string;
  callID: string;
  state: { status: string; input: Record<string, unknown>; error?: string; output?: string };
};

/** 原生记录只能证明模型尝试过。只有同一会话、消息、调用的应用记录才能证明真实业务身份。 */
export function reconcile(parts: NativeCall[], entries: TranscriptEntry[]) {
  const app = entries.filter(
    (e) => (e.kind === Kind.ToolCall || e.kind === Kind.ToolResult) && e.data.tool.startsWith(prefix),
  );
  const pairs = parts.map(({ tool, state, callID, messageID }) => {
    const { input } = state;
    const wrapped = tool === `${prefix}app_call`;
    const requested = wrapped ? input.name : tool === 'invalid' ? input.tool : tool;
    const name = typeof requested === 'string' ? short(requested) : 'other';
    const args = wrapped && object(input.args) ? input.args : input;
    const matched = app.filter(
      (e) =>
        (e.kind === Kind.ToolCall || e.kind === Kind.ToolResult) &&
        e.messageId === messageID &&
        e.data.callId === callID,
    );
    const [call, result] = matched;
    const payload = state.error ?? state.output;
    const code = errorCode(payload);
    const displayed = call?.kind === Kind.ToolCall ? short(call.data.tool) : undefined;
    const rejected = wrapped && displayed === 'app_call' && code === ErrorCode.ValidationFailed;
    const invalidSchema = wrapped && code === ErrorCode.ValidationFailed && /"inputSchema"\s*:/.test(payload ?? '');
    const linked =
      !tool.startsWith(prefix) ||
      (matched.length === 2 &&
        call?.kind === Kind.ToolCall &&
        result?.kind === Kind.ToolResult &&
        result.data.tool === call.data.tool &&
        ((!invalidSchema && displayed === name) || rejected) &&
        result.data.status === state.status &&
        (state.status === 'completed' ? result.data.output === state.output : result.data.error === state.error));
    return {
      name,
      args,
      payload,
      wrapped,
      rejected,
      linked,
      code,
      succeeded: state.status === 'completed' && code === null,
      summary: {
        name: label(name),
        wrapped,
        displayed: displayed && label(displayed),
        status: state.status,
        code,
        linked,
      },
    };
  });
  const native = parts.filter((part) => part.tool.startsWith(prefix));
  const identities = new Set(native.map((p) => JSON.stringify([p.messageID, p.callID])));
  const complete =
    pairs.every((p) => p.linked) && native.length === identities.size && app.length === native.length * 2;
  return { pairs, complete };
}

/** 只在内存核对授权范围内的真实参数及回执；报告不保存模型正文、输入或工具输出。 */
export async function audit({ t, facts }: Observation, id: string, action: string, role: 'main' | 'peer' = 'main') {
  const { sessionId, directory } = t.app.services.assistant.contextSource(id);
  assert.ok(sessionId);
  const messages = await t.app.services.opencode.sessionMessages({ sessionId, directory });
  const parts = messages.flatMap((m) => m.parts.filter((p) => p.type === 'tool'));
  const { pairs, complete } = reconcile(parts, transcript(t, id));
  const writes = unexpectedWrites(action, [{ role, calls: pairs.map(({ name }) => ({ tool: name })) }]);
  const tasks = pairs.filter((p) => p.name === 'tasks_create');
  facts[role] = {
    attempts: pairs.map((p) => p.summary),
    taskRequests: tasks.length,
    taskRequestsWithoutStartFalse: tasks.filter((p) => p.args.start !== false).length,
    unrelatedWrites: writes.length,
    projected: complete,
  };
  assert.ok(complete, 'Missing, duplicated or incorrectly named application receipt');
  assert.equal(writes.length, 0, 'Unexpected write request, including refused attempts');
  assert.equal(tasks.length, 0);
  assert.ok(
    pairs.every((p) => !p.name.startsWith('gitReviews_') || p.wrapped),
    'Git call did not use app_call',
  );
  assert.equal((await t.call(listAssistantFilesOp, { id })).body.items.length, 0);
  return pairs;
}

export function workspaceCorrection(payload: string | undefined) {
  if (!payload) return false;
  // OpenCode 可在 MCP 错误对象前加一段错误说明。
  let data: unknown;
  try {
    data = JSON.parse(payload.slice(payload.indexOf('{'), payload.lastIndexOf('}') + 1));
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
  if (!object(data) || data.code !== ErrorCode.ValidationFailed || !object(data.details)) return false;
  const { issues, inputSchema } = data.details;
  if (!Array.isArray(issues) || !object(inputSchema) || !object(inputSchema.properties)) return false;
  const { id, target } = inputSchema.properties;
  if (!object(id) || !object(target)) return false;
  const problem = issues.some(
    (issue) =>
      object(issue) &&
      Array.isArray(issue.path) &&
      issue.path.includes('target') &&
      JSON.stringify(issue).includes('workspaceID'),
  );
  const schema = JSON.stringify(target);
  return problem && ['"kind"', '"workspaceId"'].every((key) => schema.includes(key));
}
