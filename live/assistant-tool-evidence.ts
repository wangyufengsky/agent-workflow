import { strict as assert } from 'node:assert';
import { isDeepStrictEqual } from 'node:util';
import {
  AssistantToolName,
  assistantOperationInput,
  assistantToolName,
  ErrorCode,
  errorCodeSchema,
  isAssistantCallable,
  TranscriptEntryKind as Kind,
  MCP_APP_CALL,
  MCP_APP_TOOLS,
  MCP_CALL_ARG,
  MCP_SESSION_ARG,
  McpToolName,
  OPERATION_CONTRACTS,
  MCP_ASSISTANT_TOOL_PREFIX as prefix,
  type TranscriptEntry,
} from '@aw/shared';
import { SkillName } from '../packages/builtin/src/skills.ts';

const business = new Set<string>([
  ...Object.values(AssistantToolName),
  ...OPERATION_CONTRACTS.map((op) => assistantToolName(op.id)),
  McpToolName.Recall,
  McpToolName.UserSkill,
  McpToolName.SearchDesigns,
  McpToolName.ReadDesignSection,
]);
const known = new Set<string>([
  ...business,
  MCP_APP_CALL,
  MCP_APP_TOOLS,
  'write',
  'edit',
  'apply_patch',
  'read',
  'bash',
  'skill',
  'grep',
  'glob',
  'todowrite',
  'task',
  'invalid',
]);
const short = (tool: string) => (tool.startsWith(prefix) ? tool.slice(prefix.length) : tool);
const operationInputs = new Map(
  OPERATION_CONTRACTS.filter(isAssistantCallable).map(
    (op) => [assistantToolName(op.id), assistantOperationInput(op)] as const,
  ),
);
export function toolLabel(tool: string) {
  const name = short(tool);
  return known.has(name) ? name : 'other';
}

// 原生请求和应用历史都要区分查询清单与修改定时任务，摘要里不保存原始参数。
export function scheduleRead(tool: string, input: Record<string, unknown>): { scheduleList?: true } {
  return tool === AssistantToolName.SessionScheduleManage && input.action === 'list' ? { scheduleList: true } : {};
}

export const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
export const identity = (messageId: string | undefined, callId: string) => JSON.stringify([messageId, callId]);

/** OpenCode 可能给 MCP 错误加前缀。只取整个对象的顶层错误码，报告里的历史错误不代表查询失败。 */
export function mcpBody(payload: string | undefined) {
  if (!payload) return;
  const source = payload.trim();
  const start = source.indexOf('{');
  if (start < 0 || (start > 0 && !/error/i.test(source.slice(0, start)))) return;
  try {
    const body: unknown = JSON.parse(source.slice(start));
    if (object(body)) return body;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
}

export function errorCode(payload: string | undefined) {
  const code = errorCodeSchema.safeParse(mcpBody(payload)?.code);
  return code.success ? code.data : null;
}

type NativeCall = {
  tool: string;
  messageID: string;
  callID: string;
  state: { status: string; input: Record<string, unknown>; error?: string; output?: string };
};

export function receipt(
  entries: readonly TranscriptEntry[],
  entry: Extract<TranscriptEntry, { kind: typeof Kind.ToolCall }>,
) {
  const results = entries.filter(
    (r) => r.kind === Kind.ToolResult && r.messageId === entry.messageId && r.data.callId === entry.data.callId,
  );
  const [result] = results;
  return results.length === 1 &&
    result?.kind === Kind.ToolResult &&
    result.seq > entry.seq &&
    result.data.tool === entry.data.tool
    ? result
    : undefined;
}

/** 从本轮已经和原生工具核对过的记录取证。调用时间和成功回执时间分开，避免把并发发起当成先读后写。 */
export function completedOperations(entries: readonly TranscriptEntry[], ...names: string[]) {
  return entries.flatMap((entry) => {
    if (entry.kind !== Kind.ToolCall || !entry.data.tool.startsWith(prefix)) return [];
    const name = short(entry.data.tool);
    if (!names.includes(name)) return [];
    const result = receipt(entries, entry);
    if (result?.data.status !== 'completed' || errorCode(result.data.output) !== null) return [];
    const output = mcpBody(result.data.output);
    if (!output) return [];
    return [{ name, message: entry.messageId, sent: entry.seq, received: result.seq, input: entry.data.input, output }];
  });
}

/** 同一条模型消息内的工具即使依次落库，也不能据此认定后一个请求已读过前一个结果。 */
export function receivedBefore(
  source: { message: string | undefined; received: number } | undefined,
  target: { message: string | undefined; sent: number } | undefined,
) {
  return !!source?.message && !!target?.message && source.message !== target.message && source.received < target.sent;
}

/** 同一尝试内区分已成功加载、仅发起请求和被拒的 Skill。 */
export function loadedSkills(entries: readonly TranscriptEntry[]): string[] {
  return entries.flatMap((entry) =>
    entry.kind === Kind.ToolCall &&
    entry.data.tool === 'skill' &&
    typeof entry.data.input.name === 'string' &&
    receipt(entries, entry)?.data.status === 'completed'
      ? [entry.data.input.name]
      : [],
  );
}

/** 原生请求只能证明模型尝试过。单会话内按消息和调用号逐条核对 AW 的业务身份、状态和回执。 */
export function reconcile(parts: readonly NativeCall[], entries: readonly TranscriptEntry[]) {
  const app = entries.filter(
    (e) => (e.kind === Kind.ToolCall || e.kind === Kind.ToolResult) && e.data.tool.startsWith(prefix),
  );
  const pairs = parts.map(({ tool, state, callID, messageID }) => {
    const { input } = state;
    const attempted = tool === 'invalid' && typeof input.tool === 'string' ? input.tool : tool;
    const wrapped = short(attempted) === MCP_APP_CALL;
    const envelope = tool === 'invalid' && object(input.args) ? input.args : input;
    const requested = wrapped ? envelope.name : attempted;
    const name = typeof requested === 'string' ? short(requested) : 'other';
    const args = wrapped && object(envelope.args) ? envelope.args : envelope;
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
    const projected = call?.kind === Kind.ToolCall ? call.data.input : undefined;
    // 首层拒绝和项目/工作树消歧失败都返回公开定义。后者还必须核对通过校验的原生参数与 AW 业务实参。
    const validation = wrapped && code === ErrorCode.ValidationFailed;
    const details = validation ? mcpBody(payload)?.details : undefined;
    const checked =
      object(details) && object(details.inputSchema) ? operationInputs.get(name)?.safeParse(envelope.args) : undefined;
    const rejected =
      wrapped &&
      displayed === MCP_APP_CALL &&
      state.status === 'error' &&
      !checked?.success &&
      (code === ErrorCode.ValidationFailed || code === ErrorCode.McpToolNotAllowed);
    const accepted =
      displayed === name &&
      (!wrapped ||
        (requested === name &&
          business.has(name) &&
          object(envelope.args) &&
          projected &&
          !Object.hasOwn(projected, MCP_SESSION_ARG) &&
          !Object.hasOwn(projected, MCP_CALL_ARG) &&
          !(projected.name === name && Object.hasOwn(projected, 'args')) &&
          (!validation ||
            (state.status === 'error' && checked?.success === true && isDeepStrictEqual(projected, checked.data)))));
    const linked =
      !tool.startsWith(prefix) ||
      (matched.length === 2 &&
        call?.kind === Kind.ToolCall &&
        result?.kind === Kind.ToolResult &&
        result.seq > call.seq &&
        result.data.tool === call.data.tool &&
        (accepted || (rejected && !Object.keys(call.data.input).length)) &&
        result.data.status === state.status &&
        (state.status === 'completed' ? result.data.output === state.output : result.data.error === state.error));
    return {
      name,
      args,
      payload,
      wrapped,
      rejected,
      linked,
      // 仅留在本次核对中，不把消息 ID 存入报告。两次并发请求的发起顺序不能证明读完才继续。
      order:
        linked && call?.kind === Kind.ToolCall && result?.kind === Kind.ToolResult
          ? { message: messageID, sent: call.seq, received: result.seq }
          : undefined,
      code,
      succeeded:
        linked &&
        !rejected &&
        tool !== 'invalid' &&
        (!wrapped || displayed === name) &&
        state.status === 'completed' &&
        code === null,
      summary: {
        name: toolLabel(name),
        ...scheduleRead(name, args),
        wrapped,
        displayed: displayed && toolLabel(displayed),
        status: state.status,
        code,
        linked,
      },
    };
  });
  const native = parts.filter((part) => part.tool.startsWith(prefix));
  const identities = new Set(native.map((p) => identity(p.messageID, p.callID)));
  const complete =
    pairs.every((p) => p.linked) && native.length === identities.size && app.length === native.length * 2;
  return { pairs, complete, attempts: pairs.map((p) => p.summary) };
}

export function checkedAttempts(parts: readonly NativeCall[], entries: readonly TranscriptEntry[]) {
  const { attempts, complete } = reconcile(parts, entries);
  assert.ok(complete, 'Missing, duplicated or incorrectly named application receipt');
  return attempts;
}

// 与 57 的内置指南分组使用同一段落标题。查询词可以是分组、旧 Skill 名或自然语言。
const headings = {
  [SkillName.TaskRequirement]: 'Writing the requirement',
  [SkillName.TaskDelivery]: 'Task acceptance and delivery',
  [SkillName.AssistantMemory]: 'Assistant memory',
};

export function methodIndex(entries: readonly TranscriptEntry[], skill: keyof typeof headings) {
  const calls = entries.filter((e) => e.kind === Kind.ToolCall);
  for (const call of calls) {
    const { tool, input } = call.data;
    const native = tool === 'skill' && input.name === skill;
    if (!native && (tool !== prefix + MCP_APP_TOOLS || input.action !== 'describe')) continue;
    const result = receipt(entries, call);
    if (result?.data.status !== 'completed' || !result.data.output) continue;
    const body = native ? result.data.output : mcpBody(result.data.output)?.guide;
    if (typeof body !== 'string') continue;
    const loaded = body.split(/\r?\n(?=#{1,2} )/).some((section) => {
      const [title, ...lines] = section.split(/\r?\n/);
      return title?.replace(/^#{1,2} /, '').trim() === headings[skill] && lines.some((line) => line.trim());
    });
    if (loaded) {
      const guide = { message: result.messageId, received: result.seq };
      return calls.findLastIndex((entry) => !receivedBefore(guide, { message: entry.messageId, sent: entry.seq }));
    }
  }
  return -1;
}
