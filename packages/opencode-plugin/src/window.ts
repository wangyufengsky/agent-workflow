import { isDeepStrictEqual } from 'node:util';
import type { ProgressRecord, ProjectionPiece, ProjectionReceipt, WindowCheckpoint, WindowMeasure } from '@aw/shared';
import {
  actionReceipts,
  billedStep,
  bytes,
  closedThrough,
  hasModelContent,
  inputBand,
  type Messages,
  prefixDigest,
  RECOVERY_RATIO,
  revision,
  SOFT_BUDGET_RATIO,
  SUMMARY_LABEL,
  type UsageSample,
  verifyPrefix,
} from '@aw/shared/context';
import { feedback, progress } from './progress.ts';
import { WindowError } from './transport.ts';
import {
  hash,
  isSystem,
  type JsonObject,
  meter,
  nameOf,
  object,
  toolResult,
  toolSizes,
  type Wire,
  workingSet,
} from './wire.ts';

export type WindowScope = {
  epoch: string;
  generation: number;
  checkpoint?: WindowCheckpoint;
  intent: string;
  progress?: ProgressRecord;
  reason?: 'overflow' | 'manual';
  smallerThan?: number;
  kind?: 'assistant' | 'attempt';
  permittedTools?: string[];
  temporary?: boolean;
  sample?: UsageSample & { generation: number };
  recallTool?: string;
  summary?: { uptoMessageId: string; summaryText: string };
  requested?: string[];
  reset?: boolean;
};
// 事件队列可能在消息转换期间才交付已读过的同一条记录。仅拒绝实际内容或完成状态的修改。
export function sourceChanged(
  message: Messages[number],
  event: Messages[number]['info'] | Messages[number]['parts'][number],
) {
  if ('messageID' in event) {
    const i = message.parts.findIndex((p) => p.id === event.id);
    if (i < 0) return true;
    const parts = message.parts.slice();
    parts[i] = event;
    return revision(message, hash) !== revision({ ...message, parts }, hash);
  }
  if (
    event.role === 'user' &&
    message.info.role === 'user' &&
    (event.agent !== message.info.agent ||
      hash([event.model, event.tools, event.system]) !==
        hash([message.info.model, message.info.tools, message.info.system]))
  )
    return true;
  return revision(message, hash) !== revision({ ...message, info: event }, hash);
}
export function activeHistory(history: Messages, prior?: WindowCheckpoint) {
  if (!prior) return history;
  const tail = history.slice(prior.through);
  const latest = history.findLast((m) => m.info.role === 'user');
  if (latest && !tail.includes(latest)) tail.unshift(latest);
  return tail;
}
export function validateWindow(history: Messages, scope: WindowScope, verified?: string) {
  const prior = scope.checkpoint;
  if (!prior || verifyPrefix(history, prior, hash, verified)) return scope;
  const { checkpoint: _, summary: __, ...reset } = scope;
  return { ...reset, reset: true };
}
function startOfBatch(m: JsonObject, id: string) {
  if (m.type === 'function_call' && m.call_id === id) return true;
  for (const value of [m.tool_calls, m.content, m.parts]) {
    if (
      Array.isArray(value) &&
      value.some((p) => object(p) && (p.id === id || (object(p.functionCall) && p.functionCall.id === id)))
    )
      return true;
  }
  return false;
}
type Tool = Extract<Messages[number]['parts'][number], { type: 'tool' }>;
// contents 协议可以不回传 OpenCode 的本地调用 ID。只匹配从请求末尾连续倒数的
// 同一批调用、参数与回执，不能按名字向前搜索更早的相同工具。
function contentsStart(wire: Wire, tools: Tool[]) {
  const calls: JsonObject[] = [];
  const replies: JsonObject[] = [];
  function matches(entry: JsonObject | undefined, tool: Tool) {
    return !!entry && entry.name === tool.tool && (entry.id === undefined || entry.id === tool.callID);
  }
  for (let i = wire.messages.length - 1; i >= 0; i--) {
    const parts = wire.messages[i]?.parts;
    if (!Array.isArray(parts)) continue;
    for (const p of parts.slice().reverse()) {
      if (!object(p)) continue;
      if (object(p.functionResponse)) replies.push(p.functionResponse);
      if (object(p.functionCall)) calls.push(p.functionCall);
    }
    if (calls.length < tools.length) continue;
    for (const tool of tools) {
      const call = calls.pop();
      if (!matches(call, tool) || !isDeepStrictEqual(call?.args ?? {}, tool.state.input)) return -1;
      if ((tool.state.status === 'completed' || tool.state.status === 'error') && !matches(replies.pop(), tool))
        return -1;
    }
    return calls.length || replies.length ? -1 : i;
  }
  return -1;
}
function batchStart(wire: Wire, rows: Messages) {
  const tools = rows.filter(hasModelContent).flatMap((m) => m.parts.filter((p) => p.type === 'tool'));
  const first = tools[0];
  if (!first) return;
  // 沿原生尾部倒数相同 ID 的批次。不同工具步可能复用同一调用号。
  let occurrences = tools.filter((p) => p.callID === first.callID).length;
  let start =
    wire.key === 'contents'
      ? contentsStart(wire, tools)
      : wire.messages.findLastIndex((m) => startOfBatch(m, first.callID) && --occurrences === 0);
  if (start < 0) throw new WindowError('cannot verify open tool batch');
  // Responses 将同一条助手消息的正文和函数调用编码为相邻的独立项。
  if (wire.key === 'input') {
    while (start > 0) {
      const lead = wire.messages[start - 1];
      if (lead?.role !== 'assistant' && lead?.type !== 'reasoning') break;
      start--;
    }
  }
  return start;
}
// OpenCode 会把部分工具附件作为独立的 user 消息放到调用之后。
// 按本轮最早的附件批次定位真实输入，用户即使逐字引用附件提示也要保留。
function currentInput(wire: Wire, history: Messages, from: number) {
  const rows = history.slice(from);
  const media = rows.findIndex((row) =>
    row.parts.some(
      (p) =>
        p.type === 'tool' && p.state.status === 'completed' && !p.state.time?.compacted && p.state.attachments?.length,
    ),
  );
  const stop = media < 0 ? undefined : batchStart(wire, rows.slice(media));
  return wire.messages.findLastIndex((m, i) => (stop === undefined || i < stop) && m.role === 'user' && !toolResult(m));
}
// 只在本步新推进边界时裁减已经由 SDK 转换的消息。旧水位已在原生消息变换中应用。
function crop(wire: Wire, history: Messages, end: number, user: number) {
  if (user < 0) throw new WindowError('current input unavailable');
  const rows = wire.messages.filter(isSystem);
  const current = wire.messages[user];
  if (!current) throw new WindowError('missing current input');
  rows.push(current);
  const i = batchStart(wire, history.slice(end));
  if (i !== undefined) {
    if (i <= user) throw new WindowError('cannot verify open tool batch');
    rows.push(...wire.messages.slice(i).filter((m) => !isSystem(m)));
  }
  return rows;
}
function priorWork(
  scope: WindowScope,
  active: ReturnType<typeof actionReceipts> | undefined,
  loop: ProgressRecord,
  minimal: boolean,
  pieces?: ProjectionPiece[],
) {
  const lines: string[] = [];

  if (active) {
    const { writes, failures, unknown } = active;
    lines.push(
      'Follow the latest request under standing constraints. No new permissions. Verify uncertain writes.',
      `Writes ${writes}, failures ${failures}, unconfirmed ${unknown}.`,
    );
    for (const a of active.actions) {
      if (minimal && !a.write && a.result === 'completed' && !active.actions.slice(-3).includes(a)) continue;
      pieces?.push({ kind: 'receipt', messageId: a.messageId, partId: a.partId, tool: a.tool, result: a.result });
      lines.push(
        a.tool + ' ' + a.object + ' ' + a.result + ' ' + a.code + ' messageId=' + a.messageId + ' partId=' + a.partId,
      );
    }
  }
  if (scope.summary) {
    lines.push('Handoff:\n' + scope.summary.summaryText);
    pieces?.push({ kind: 'summary', messageId: scope.summary.uptoMessageId });
  }
  const note = feedback(loop);
  if (note) {
    lines.push(note);
    pieces?.push({ kind: 'intervention', messageId: loop.step || scope.intent });
  }
  return lines.length ? SUMMARY_LABEL + lines.join('\n') : '';
}
function withWork(wire: Wire, rows: JsonObject[], text: string) {
  if (!text) return rows;
  const i = rows.findIndex((m) => !isSystem(m));
  if (i < 0) throw new WindowError('missing user message');
  const evidence = wire.key === 'contents' ? { role: 'user', parts: [{ text }] } : { role: 'user', content: text };
  return [...rows.slice(0, i), evidence, ...rows.slice(i)];
}
const inspectSession = 'agent-workflow-app_inspect_session_request';
// 原文回查、附件分页与收件材料需要在下一步后立即收回。工具发现没有原文，
// 不能主动截掉刚取到的项目编号或技能，否则每次 load 后都得重新查找。
function oneStepEvidence(p: Messages[number]['parts'][number]) {
  if (p.type !== 'tool') return false;
  if (p.tool === inspectSession || /^agent-workflow(?:-app)?_read_attachment$/.test(p.tool)) return true;
  if (p.tool !== 'agent-workflow_recall' && p.tool !== 'agent-workflow-app_recall') return false;
  return !('query' in p.state.input || 'load' in p.state.input);
}
// 搜索只返回命中位置。临时来信处理期间，允许连续核实同一请求的近期行文。
// 混合批次、收件材料、失败和回复都结束对照，仍受原来的近端条数、字节和水位限制。
function investigation(row: Messages[number] | undefined) {
  let request: string | undefined;
  for (const part of row?.parts ?? []) {
    if (part.type !== 'tool') continue;
    if (part.tool !== inspectSession || part.state.status !== 'completed') return;
    const { requestId, action } = part.state.input;
    if (typeof requestId !== 'string' || !requestId || (request && request !== requestId)) return;
    if (action !== 'directory' && action !== 'search' && action !== 'read') return;
    request = requestId;
  }
  return request;
}
// 过期的单步回查只收回正文，保留工具与结果的配对、源消息和语义边界。
export function historyForModel(history: Messages, scope: WindowScope): Messages {
  const active = activeHistory(history, scope.checkpoint);
  const end = active.findLastIndex(hasModelContent);
  const request =
    scope.kind === 'assistant' && scope.temporary && !scope.reset && scope.permittedTools?.includes(inspectSession)
      ? investigation(active[end])
      : undefined;
  let first = end;
  if (request) {
    let size = bytes(active[end]?.parts ?? []);
    while (first > 0 && end - first < 3 && investigation(active[first - 1]) === request) {
      size += bytes(active[first - 1]?.parts ?? []);
      if (size > 45000) break;
      first--;
    }
  }
  return active.map((row, i) => {
    if (i >= first || !row.parts.some(oneStepEvidence)) return row;
    return {
      ...row,
      parts: row.parts.map((p) => {
        if (p.type !== 'tool' || !oneStepEvidence(p)) return p;
        const state = p.state;
        if (state.status === 'completed') return { ...p, state: { ...state, output: '[expired]', attachments: [] } };
        if (state.status === 'error') return { ...p, state: { ...state, error: '[expired]' } };
        return p;
      }),
    };
  });
}
// 只在完整、已闭合的批次之间切。按真实发送体试算，正文、附件和参数与工具结果同进同出。
function cut(
  history: Messages,
  user: number,
  prior: number,
  end: number,
  fits: (from: number, latest: boolean) => boolean,
) {
  if (user < 0 || end <= user) return end;
  const batches: number[] = [];
  for (let i = end - 1; i > user && i >= prior; i--) {
    const row = history[i];
    if (!row?.parts.some((p) => p.type === 'tool')) continue;
    if (batches.length && row.parts.some(oneStepEvidence)) break;
    batches.push(i);
  }
  const oldest = batches.at(-1);
  if (oldest === undefined) return Math.max(prior, user);
  // 原有窗口整体能保留时无需为新交接计费。否则只在需要推进的批次间二分。
  const first = oldest === user + 1 ? Math.max(prior, user) : oldest;
  if (fits(first, batches.length === 1)) return first;
  let lo = 0,
    hi = batches.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (fits(batches[mid] ?? end, mid === 0)) lo = mid + 1;
    else hi = mid;
  }
  return batches[lo - 1] ?? end;
}
function hasTarget(part: Tool) {
  if (part.state.status !== 'completed') return false;
  try {
    const result: unknown = JSON.parse(part.state.output);
    return (
      object(result) &&
      Array.isArray(result.items) &&
      result.items.some((row) => object(row) && typeof row.grantId === 'string' && row.grantId.length > 0)
    );
  } catch {
    return false;
  }
}
export function planWindow(
  wire: Wire,
  history: Messages,
  scope: WindowScope,
  limit: number,
  requestId: string,
  route?: string,
) {
  const sample = scope.sample;
  const measured =
    sample && sample.limit === limit && sample.route === route && sample.after > 0
      ? billedStep(history, sample)
      : undefined;
  const drift = (payload: JsonObject) =>
    measured && sample && hash(payload.tools ?? []) === sample.toolDigest
      ? Math.max(0, measured.total / sample.after - 1)
      : 0;
  const prior = scope.checkpoint;
  const userIndex = history.findLastIndex((m) => m.info.role === 'user');
  const current = history[userIndex]?.info.id;
  const loop = progress(history, scope.intent, scope.progress);
  const latest = history.findLast(hasModelContent);
  let listedTargets = false;
  const recent: string[] = [];
  const skillInstructions: string[] = [];
  // 只在本轮近期使用的技能中寻找前置工具。普通工具结果和上一轮的材料不能代替当前技能。
  for (const message of history.slice(Math.max(history.length - 3, prior?.through ?? 0, userIndex + 1))) {
    for (const p of message.parts) {
      if (p.type !== 'tool') continue;
      // 空目录没有可供联络的对象。连续空转后的唯一恢复步也不能再由目录挤掉取证工具。
      if (p.tool === 'agent-workflow-app_list_session_targets') {
        if (loop.count >= 8 || !hasTarget(p)) continue;
        if (message === latest) listedTargets = true;
      }
      recent.push(p.tool);
      if (p.tool === 'skill' && p.state.status === 'completed') skillInstructions.push(p.state.output);
    }
  }
  const user = currentInput(wire, history, Math.max(userIndex + 1, prior?.through ?? 0));
  const goal = JSON.stringify(wire.messages[user]) ?? '';
  // 运行时目录可能含有其他节点或会话的定义。取当前角色与实际 SDK 可见工具的交集，发现和分发也沿用此集合。
  const permitted = scope.permittedTools && new Set(scope.permittedTools);
  // 服务器确认本轮等待已经登记时，只需给出收尾文字。不能再调用原生工具或外部 MCP。
  const settled =
    scope.kind === 'assistant' && permitted?.size === 0 && recent.includes('agent-workflow-app_wait_for_sessions');
  const allowed = permitted
    ? {
        ...wire,
        tools: settled
          ? []
          : wire.tools.filter((t) => !/^agent-workflow(?:-app)?_/.test(nameOf(t)) || permitted.has(nameOf(t))),
      }
    : wire;
  // 已拿到请求号后，最小工作集优先让用户指定的等待进入持久状态。
  // 不移除任何回执。若确有后续联系人，仍可通过授权目录重新装载。
  const waitingForReplies = (latest?.parts ?? []).some(
    (p) =>
      p.type === 'tool' &&
      ((p.tool === 'agent-workflow-app_contact_session' &&
        p.state.status === 'completed' &&
        p.state.input.notice !== true &&
        /"requestId"\s*:\s*"[^"]+"/.test(p.state.output)) ||
        (p.tool === 'agent-workflow-app_wait_for_sessions' && p.state.status === 'error')),
  );
  const initial = priorWork(scope, prior, loop, false);
  const original = withWork(wire, wire.messages, initial);
  const baseline = wire.compose(original, wire.tools);
  const before = meter(wire, baseline, drift(baseline));
  const choose = (minimal: boolean) =>
    workingSet(allowed, goal, limit, recent, minimal || loop.count >= 5, {
      requested: scope.requested,
      attempt: scope.kind === 'attempt',
      waitingForReplies,
      listedTargets,
      skillInstructions,
    });
  const stopped = loop.count > 8 && loop.recovered;
  const startMinimal = loop.count >= 8 || scope.reason === 'overflow';
  const initialTools = choose(startMinimal);
  // 目录收缩本身不产生历史交接。用实际候选清单和匹配的账单判断是否需要退出历史。
  const candidate = wire.compose(original, initialTools);
  const trigger = meter(wire, candidate, drift(candidate)).total;
  const band = loop.count >= 8 ? 'stalled' : (scope.reason ?? inputBand(trigger, limit));
  // 未曾压缩的短会话切换持有者时，只重置旧投递状态，没有交接需要重建。
  const full =
    !stopped &&
    scope.epoch !== 'internal' &&
    ((scope.reset && scope.generation > 0) || (band !== 'normal' && band !== 'warm'));
  const target = Math.floor(limit * RECOVERY_RATIO);
  const nextStep = Math.max(128, Math.min(1024, Math.ceil(limit / 100)));
  // 手动或预热已提交的交接也在首次采用时回落，下一步按普通工作集选择工具。
  const recover = full || (prior !== undefined && prior.generation !== sample?.generation);
  const reduced = recover && !startMinimal ? choose(true) : initialTools;
  const start = prior?.through ?? 0;
  const end = full ? closedThrough(history, false, start) : 0;
  // 只有推进水位才会增加动作回执。交接正文按上代计量，首代按一次短回复预留。
  // finish 仍以管理员实际生成的正文复核完整请求。
  const cost = (from: number, advancing = false) => {
    const state = advancing ? actionReceipts(history, from, prior) : prior;
    const rows = withWork(wire, crop(wire, history, from, user), priorWork(scope, state, loop, true));
    const body = wire.compose(rows, reduced);
    return meter(wire, body, drift(body)).total + (advancing && !scope.summary ? nextStep : 0);
  };
  const first = Math.max(start, userIndex);
  const fixed = userIndex >= 0 && end > first && cost(end) > target;
  const through = cut(history, userIndex, start, end, (from, latest) => {
    if (band === 'stalled' && !latest) return false;
    const total = cost(from, from > start);
    // 固定输入本身已超目标时，在扣除下一步预留后的空间内保留连续的完整批次。
    return fixed || (from === first && band === 'compact' && latest)
      ? total + nextStep < limit * SOFT_BUDGET_RATIO
      : total <= target;
  });
  const advance =
    through > (prior?.through ?? 0) ? { through, digest: prefixDigest(history, through, hash, prior) } : undefined;

  function finish(adopted?: { state: WindowCheckpoint; summaryText: string }) {
    if (advance && (!adopted || adopted.state.digest !== advance.digest || adopted.state.through !== through))
      throw new WindowError('handoff unavailable');
    const state = adopted?.state ?? prior;
    const summary = adopted ? { summaryText: adopted.summaryText, uptoMessageId: adopted.state.last } : scope.summary;
    const kept = advance ? crop(wire, history, through, user) : wire.messages;
    const rebuild = (minimal: boolean) => {
      const pieces: ProjectionPiece[] = [];
      const text = priorWork(summary ? { ...scope, summary } : scope, state, loop, minimal, pieces);
      const rows = withWork(wire, kept, text);
      const tools = minimal ? reduced : initialTools;
      const body = wire.compose(rows, tools);
      return { body, after: meter(wire, body, drift(body)), tools, pieces };
    };
    let minimal = startMinimal;
    let plan = rebuild(minimal);
    let attempts = full ? 1 : 0;
    // 第二轮直接收敛到最小工具集合和必要的协议尾部。已是最小请求时不重复重建。
    if (!minimal && recover && plan.after.total > target && limit > 0) {
      minimal = true;
      attempts++;
      plan = rebuild(true);
    }
    const { after, tools, body, pieces } = plan;
    // P 已含估算安全量。不可约的最小请求超过回落目标时，再为下一步短回执留下独立空间。
    const stepReserve = recover && after.total > target && limit > 0 ? nextStep : 0;
    const reason = stopped
      ? 'no_progress'
      : scope.smallerThan !== undefined && after.estimate >= scope.smallerThan
        ? 'not_smaller'
        : !limit
          ? 'unknown_limit'
          : after.total >= limit * SOFT_BUDGET_RATIO
            ? 'input_limit'
            : after.total + stepReserve >= limit * SOFT_BUDGET_RATIO
              ? 'next_step'
              : null;
    if (loop.count === 8) loop.recovered = true;
    const tail = activeHistory(history, state);
    const sent = tail.filter(hasModelContent).map((m) => m.info.id);
    for (const messageId of sent) pieces.push({ messageId, kind: messageId === current ? 'protected' : 'original' });
    const receipt: ProjectionReceipt = {
      sent,
      pieces,
      folded: [],
      protected: current ? [current] : [],
      // 详情页按连续水位还原旧坐标，不随每一步上报完整历史。
      summarized:
        state && state.through <= 128
          ? history
              .slice(0, state.through)
              .filter((m) => m.info.id !== current)
              .map((m) => m.info.id)
          : [],
      anchor: state?.last ?? null,
      summaryText: null,
      ...(summary && { appliedDigest: hash([summary.uptoMessageId, summary.summaryText]) }),
    };
    const step = history.at(-1)?.info.id ?? scope.intent;
    const window: WindowMeasure = {
      requestId,
      intent: scope.intent,
      step,
      ...(current && { userId: current }),
      generation: state?.generation ?? scope.generation,
      first: state?.first ?? null,
      last: state?.last ?? null,
      tail: history[state?.through ?? 0]?.info.id ?? null,
      covered: state ? Object.values(state.counts).reduce((a, b) => a + b, 0) : 0,
      eligible: state?.through ?? 0,
      scanned: (state?.through ?? 0) - (prior?.through ?? 0),
      parts: state?.parts ?? 0,
      margin: after.margin,
      beforeMargin: before.margin,
      ...(stepReserve && { stepReserve }),
      trigger,
      target,
      band,
      bytes: after.size,
      ...(route && { route }),
      toolDigest: hash(body.tools ?? []),
      toolCount: tools.length,
      toolCountBefore: wire.tools.length,
      toolGroups: { before: toolSizes(wire.tools), after: toolSizes(tools) },
      toolTokensBefore: before.toolTokens,
      mode: reason
        ? 'blocked'
        : recover && after.total > target
          ? 'degraded'
          : minimal
            ? 'minimal'
            : full
              ? 'rebuilt'
              : 'normal',
      reason,
      recall: !!scope.recallTool,
      attempts,
      noProgress: loop.count,
      recovered: loop.recovered,
      writes: loop.writes,
      ...(loop.count && loop.last && { lastAction: loop.last.split(' / ')[0] }),
    };
    return {
      before,
      after,
      window,
      receipt,
      body,
      state,
      calibrated: !!measured && sample?.toolDigest === window.toolDigest,
      progress: loop,
      tools: allowed.tools.map(nameOf).filter(Boolean),
      selected: tools.map(nameOf).filter(Boolean),
    };
  }
  return { advance, finish };
}
