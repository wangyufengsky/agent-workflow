import {
  assistantToolName,
  errorCodeSchema,
  MCP_ASSISTANT_TOOL_PREFIX,
  OPERATION_CONTRACTS,
  OperationRisk,
  TranscriptEntryKind,
} from '@aw/shared';
import type { TestApp } from '../packages/server/test/helpers/app.ts';

/** 仅保留白名单中的业务错误码，绝不持久化工具输入、响应、路径或用户文本。 */
export function errorCode(output?: string) {
  if (!output) return null;
  const code = errorCodeSchema.safeParse(/"code"\s*:\s*"([A-Z_0-9]+)"/.exec(output)?.[1]);
  return code.success ? code.data : null;
}

export function transcript(t: TestApp, id: string) {
  const { assistant } = t.app.services;
  let page = assistant.history(id);
  const entries = [...page.entries];
  while (page.before !== null) {
    page = assistant.history(id, page.before);
    entries.unshift(...page.entries);
  }
  return entries;
}

export function calls(t: TestApp, id: string) {
  const entries = transcript(t, id);
  return entries.flatMap((e) => {
    if (e.kind !== TranscriptEntryKind.ToolCall) return [];
    const result = entries.find((r) => r.kind === TranscriptEntryKind.ToolResult && r.data.callId === e.data.callId);
    const receipt = result?.kind === TranscriptEntryKind.ToolResult ? result.data : undefined;
    return [
      {
        tool: e.data.tool.startsWith(MCP_ASSISTANT_TOOL_PREFIX)
          ? e.data.tool.slice(MCP_ASSISTANT_TOOL_PREFIX.length)
          : e.data.tool,
        at: e.ts,
        status: receipt?.status ?? 'missing',
        code: errorCode(receipt?.error ?? receipt?.output),
      },
    ];
  });
}

/** 每个模型步骤按原生 step-finish 计一次。子会话和审查员均使用自己的实际目录。 */
export async function usage(t: TestApp, sessionID: string, directory: string) {
  const { data } = await t.app.services.runtime
    .sdk()
    .session.messages({ sessionID, directory }, { throwOnError: true });
  return data.flatMap(({ info, parts }) => {
    if (info.role !== 'assistant') return [];
    return parts.flatMap((part) => {
      if (part.type !== 'step-finish') return [];
      const { input, output, reasoning, cache } = part.tokens;
      return [
        {
          model: `${info.providerID}/${info.modelID}`,
          input: input + cache.read + cache.write,
          output,
          reasoning,
          read: cache.read,
          write: cache.write,
        },
      ];
    });
  });
}

export function totals(steps: Awaited<ReturnType<typeof usage>>) {
  const sum = (key: 'input' | 'output' | 'reasoning' | 'read' | 'write') =>
    steps.length === 0 ? null : steps.reduce((n, step) => n + step[key], 0);
  return {
    firstInput: steps[0]?.input ?? null,
    steps: steps.length,
    input: sum('input'),
    output: sum('output'),
    reasoning: sum('reasoning'),
    cacheRead: sum('read'),
    cacheWrite: sum('write'),
  };
}

const writes = new Set([
  ...OPERATION_CONTRACTS.filter((op) => op.risk !== OperationRisk.Read).map((op) => assistantToolName(op.id)),
  'session_spawn',
  'session_send',
  'delegate_work',
  'session_schedule_create',
  'session_schedule_manage',
  'write',
  'edit',
  'apply_patch',
]);

/** 记录所有尝试，误要求新建任务不能因最后派发正确而通过；附加读取不计为误写。 */
export function unexpectedWrites(action: string, sessions: { role: string; calls: { tool: string }[] }[]) {
  return sessions.flatMap(({ role, calls }) => {
    const allowed = role === 'main' ? action : 'session_send';
    return calls.filter(({ tool }) => writes.has(tool) && tool !== allowed).map(({ tool }) => ({ role, tool }));
  });
}
