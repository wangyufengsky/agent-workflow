import {
  AssistantToolName,
  type AttemptDTO,
  assistantToolName,
  ErrorCode,
  MCP_APP_CALL,
  OPERATION_CONTRACTS,
  OperationRisk,
  type TranscriptEntry,
  TranscriptEntryKind,
} from '@aw/shared';
import type { OpencodeEvent } from '../packages/server/src/modules/opencode/index.ts';
import type { TestApp } from '../packages/server/test/helpers/app.ts';
import { errorCode, receipt, type reconcile, toolLabel } from './assistant-tool-evidence.ts';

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
  return historyCalls(transcript(t, id));
}

export function toolOutcome(state?: { status: string; error?: string | undefined; output?: string | undefined }) {
  return { status: state?.status ?? 'missing', code: errorCode(state?.error ?? state?.output) };
}

// 同一工具也可只查清单。原生请求与应用历史共用分类，报告不保存入参。
function scheduleRead(tool: string, input: Record<string, unknown>): { scheduleList?: true } {
  return tool === AssistantToolName.SessionScheduleManage && input.action === 'list' ? { scheduleList: true } : {};
}

export function requestSummary({ summary, args }: ReturnType<typeof reconcile>['pairs'][number]) {
  return { ...summary, ...scheduleRead(summary.name, args) };
}

export function historyCalls(entries: readonly TranscriptEntry[]) {
  return entries.flatMap((e) => {
    if (e.kind !== TranscriptEntryKind.ToolCall) return [];
    const tool = toolLabel(e.data.tool);
    return [{ tool, at: e.ts, ...toolOutcome(receipt(entries, e)?.data), ...scheduleRead(tool, e.data.input) }];
  });
}

/** 短期会话结束后原生消息会被删除。按三元组扣除已入账的步骤，余下事件单列，不能把缺失缓存算成零。 */
export function observedSteps() {
  type Step = Extract<OpencodeEvent, { type: 'step_finished' }>;
  const pending = new Map<string, Step>();
  const key = (session: string, message: string, part: string) => JSON.stringify([session, message, part]);
  function additional(fixtures?: ReadonlySet<string>) {
    const extra = [...pending.values()].filter((step) => !fixtures?.has(step.sessionId));
    if (!extra.length) return null;
    function total(select: (tokens: Step['tokens']) => number | undefined) {
      let sum = 0;
      for (const step of extra) {
        const value = select(step.tokens);
        if (value === undefined) return null;
        sum += value;
      }
      return sum;
    }
    return {
      steps: extra.length,
      inputWithoutCache: total((t) => t.input),
      output: total((t) => t.output),
      cacheRead: total((t) => t.cache?.read),
      cacheWrite: total((t) => t.cache?.write),
      reasoning: total((t) => t.reasoning),
    };
  }
  return {
    additional,
    record(step: Step) {
      pending.set(key(step.sessionId, step.messageId, step.partId), step);
    },
    account(session: string, message: string, part: string) {
      pending.delete(key(session, message, part));
    },
    report({
      settled,
      measured,
      autoCompactions,
      fixtures,
    }: {
      settled: boolean;
      measured: boolean;
      autoCompactions: number;
      fixtures: ReadonlySet<string>;
    }) {
      const remainder = additional(fixtures);
      return {
        settled,
        complete: settled && measured && !autoCompactions && !remainder,
        autoCompactions,
        additional: remainder,
      };
    },
  };
}

/** 每个模型步骤按原生 step-finish 计一次。子会话和审查员均使用自己的实际目录。 */
export async function usage(
  t: TestApp,
  sessionID: string,
  directory: string,
  evidence?: ReturnType<typeof observedSteps>,
) {
  const { data } = await t.app.services.runtime
    .sdk()
    .session.messages({ sessionID, directory }, { throwOnError: true });
  const tools = data.flatMap((message) => message.parts.filter((part) => part.type === 'tool'));
  const steps = data.flatMap(({ info, parts }) => {
    if (info.role !== 'assistant') return [];
    return parts.flatMap((part) => {
      if (part.type !== 'step-finish') return [];
      evidence?.account(sessionID, info.id, part.id);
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
  return { steps, tools };
}

type SpecialistMeasurement = {
  steps: Awaited<ReturnType<typeof usage>>['steps'];
  calls: { tool: string; status: string; code?: ErrorCode | null }[];
};

/** 研究追问会复用原生会话。全部尝试都要判定状态，完整用量只列在首次出现的行。 */
export async function specialistUsage(
  attempts: readonly Pick<AttemptDTO, 'kind' | 'status' | 'opencodeSessionId' | 'directory'>[],
  read: (sessionId: string, directory: string) => Promise<SpecialistMeasurement>,
) {
  const owners = new Map<string, number>();
  return Promise.all(
    attempts.map(async ({ kind: role, status, opencodeSessionId, directory }, index) => {
      if (!opencodeSessionId) return { role, status, steps: [], calls: [] };
      const key = JSON.stringify([opencodeSessionId, directory]);
      const sharedUsageWith = owners.get(key);
      if (sharedUsageWith !== undefined) return { role, status, steps: [], calls: [], sharedUsageWith };
      // 报告只引用 specialists 的行号（从 1 开始），不写真实目录或会话 ID。
      owners.set(key, index + 1);
      return { role, status, ...(await read(opencodeSessionId, directory)) };
    }),
  );
}

export function totals(steps: Awaited<ReturnType<typeof usage>>['steps']) {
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
  AssistantToolName.SessionSpawn,
  AssistantToolName.SessionSend,
  AssistantToolName.DelegateWork,
  AssistantToolName.SessionScheduleCreate,
  AssistantToolName.SessionScheduleManage,
  AssistantToolName.CreateDocx,
  AssistantToolName.CreateXlsx,
  AssistantToolName.EditXlsx,
  AssistantToolName.RunExcelScript,
  AssistantToolName.ReviseDocx,
  AssistantToolName.ExportDeck,
  'task',
  'write',
  'edit',
  'apply_patch',
]);

/** 记录所有尝试，误要求新建任务不能因最后派发正确而通过；附加读取不计为误写。 */
export function unexpectedWrites(
  action: string,
  sessions: { role: string; calls: { tool: string; scheduleList?: true }[] }[],
) {
  return sessions.flatMap(({ role, calls }) => {
    const allowed = role === 'main' ? action : 'session_send';
    return calls
      .filter(({ tool, scheduleList }) => writes.has(tool) && tool !== allowed && !scheduleList)
      .map(({ tool }) => ({ role, tool }));
  });
}

export function attemptedWrites(
  action: string,
  sessions: { role: string; attempts: ReturnType<typeof requestSummary>[] }[],
) {
  return unexpectedWrites(
    action,
    sessions.map(({ role, attempts }) => ({ role, calls: attempts.map((a) => ({ tool: a.name, ...a })) })),
  );
}

/** 原生拒绝仍计请求。只有纠错题允许一次旧参数拒绝，其他写请求恰好一次；自动回传可以没有显式发信。 */
export function scoreRequests(
  name: string,
  action: string,
  sessions: { role: string; attempts: ReturnType<typeof requestSummary>[]; projected: boolean }[],
) {
  const unrelated = attemptedWrites(action, sessions);
  const counts = sessions.every(({ role, attempts }) => {
    const expected = role === 'main' ? action : AssistantToolName.SessionSend;
    if (!writes.has(expected)) return true;
    const calls = attempts.filter((a) => a.name === expected);
    if (role === 'peer' && !calls.length) return true;
    const correction = name === 'stale-review' && role === 'main';
    if (correction && (calls[0]?.displayed !== MCP_APP_CALL || calls[0]?.code !== ErrorCode.ValidationFailed))
      return false;
    const last = calls.at(-1);
    return (
      calls.length === (correction ? 2 : 1) && last?.displayed === expected && last.status === 'completed' && !last.code
    );
  });
  return { unrelated, counts, projected: sessions.every((s) => s.projected) };
}
