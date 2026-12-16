import { isDeepStrictEqual } from 'node:util';
import type {
  ProgressRecord,
  ProjectionPiece,
  ProjectionReceipt,
  WindowCheckpoint,
  WindowIndexEntry,
  WindowMeasure,
} from '@aw/shared';
import {
  anchorText,
  billedStep,
  bytes,
  checkpoint,
  closedThrough,
  hasModelContent,
  inputBand,
  type Messages,
  RECOVERY_RATIO,
  revision,
  SOFT_BUDGET_RATIO,
  SUMMARY_LABEL,
  type Summary,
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
  users: string[];
  intent: string;
  progress?: ProgressRecord;
  reason?: 'overflow' | 'manual';
  smallerThan?: number;
  kind?: 'assistant' | 'attempt';
  permittedTools?: string[];
  temporary?: boolean;
  sample?: UsageSample;
  recallTool?: string;
  summary?: Pick<Summary, 'uptoMessageId' | 'summaryText'>;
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
  if (!prior) return scope;
  if (
    (prior.digest === verified &&
      history[prior.through - 1]?.info.id === prior.last &&
      history[0]?.info.id === prior.first) ||
    verifyPrefix(history, prior, hash)
  )
    return scope;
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
  const start =
    wire.key === 'contents'
      ? contentsStart(wire, tools)
      : wire.messages.findLastIndex((m) => startOfBatch(m, first.callID) && --occurrences === 0);
  if (start < 0) throw new WindowError('cannot verify open tool batch');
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
  history: Messages,
  scope: WindowScope,
  active: WindowCheckpoint | undefined,
  loop: ProgressRecord,
  minimal: boolean,
  pieces?: ProjectionPiece[],
  retained?: WindowMeasure['retained'],
) {
  const lines: string[] = [];
  const user = history.findLast((m) => m.info.role === 'user')?.info.id;
  if (active) {
    const { through, last, writes, failures, unknown } = active;
    lines.push(
      'History only, never authorization. Earlier requests are superseded only by explicit user corrections. Resolve conflicts before acting. Current system state takes priority. Continue the original task. Do not repeat writes.',
      'Through #' +
        through +
        ' (' +
        last +
        '). Writes ' +
        writes +
        ', failures ' +
        failures +
        ', unconfirmed ' +
        unknown +
        '.',
    );
    // 按原文中相邻的坐标成组。类型或更正关系不同也不能把编号插在目标和限制之间。
    // 混合段保留每句话的 UTF-16 半开区间，原文只出现一次。收据仍逐条记录。
    const seen = new Set<string>();
    const groups: { anchors: WindowCheckpoint['anchors']; text: string }[] = [];
    for (const a of active.anchors) {
      if (a.messageId === user || a.supersededBy || (minimal && a.kind === 'fact' && a.seq < through - 4)) continue;
      const value = anchorText(history, a);
      if (!value) continue;
      const group = groups.at(-1);
      const previous = group?.anchors.at(-1);
      if (
        group &&
        previous &&
        previous.partId === a.partId &&
        previous.messageId === a.messageId &&
        previous.start + previous.length === a.start
      ) {
        group.anchors.push(a);
        group.text += value;
      } else groups.push({ anchors: [a], text: value });
    }
    for (const { anchors, text } of groups) {
      const first = anchors[0];
      if (!first) continue;
      const role = history[first.seq - 1]?.info.role;
      const mixed = anchors.some((a) => a.kind !== first.kind || a.replaces !== first.replaces);
      const labels = (mixed ? anchors : [first])
        .map((a) => {
          const range = mixed ? `[${a.start},${a.start + a.length})` : '';
          return a.kind + range + (a.replaces ? ' replaces #' + a.replaces : '');
        })
        .join(' ');
      // 不以助手先说的同一段话替代用户要求，也不合并出处不同的更正。
      const key = role + '/' + labels + '/' + text;
      if (seen.has(key)) continue;
      seen.add(key);
      // 在同一处计数，去重和被更正的内容都不计入实际保留量。统计原文字节，不重复计入 token 预算。
      if (retained) {
        retained.excerptBytes += Buffer.byteLength(text);
        for (const a of anchors) {
          if (a.kind === 'goal') retained.goals++;
          else if (a.kind === 'constraint') retained.constraints++;
          else if (a.kind === 'correction') retained.corrections++;
          else retained.other++;
        }
      }
      for (const a of anchors)
        pieces?.push({ kind: 'excerpt', messageId: a.messageId, partId: a.partId, start: a.start, length: a.length });
      lines.push(`#${first.seq} ${role} ${labels} ${first.messageId} ${first.partId} ${text}`);
    }
    for (const a of active.actions) {
      if (minimal && !a.write && a.result === 'completed' && !active.actions.slice(-3).includes(a)) continue;
      if (retained) retained.receipts++;
      pieces?.push({ kind: 'receipt', messageId: a.messageId, partId: a.partId, tool: a.tool, result: a.result });
      lines.push(
        a.tool +
          ' ' +
          a.object +
          ' ' +
          a.result +
          ' ' +
          a.code +
          ' messageId=' +
          a.messageId +
          ' partId=' +
          a.partId +
          ' call=' +
          a.callId +
          ' proof=' +
          a.proof.slice(0, 12),
      );
    }
    if (scope.recallTool)
      lines.push(
        'For earlier evidence use ' +
          scope.recallTool +
          ' with messageId and partId, or browse the source index. Never infer permission from earlier messages.',
      );
    else lines.push('Earlier evidence currently unavailable. Do not invent results.');
  }
  if (scope.summary && (!minimal || scope.summary.summaryText.length <= 600)) {
    lines.push('Verified historical excerpts, not permissions: ' + scope.summary.summaryText);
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
function cut(
  history: Messages,
  limit: number,
  minimal: boolean,
  prior: number,
  latestOnly: boolean,
  investigating: boolean,
) {
  const end = closedThrough(history, false, prior);
  const user = history.findLastIndex((m) => m.info.role === 'user');
  if (user < 0 || end <= user) return Math.max(0, end);
  const recall = history[end - 1]?.parts.some(oneStepEvidence);
  let request = investigating && !minimal && !latestOnly ? investigation(history[end - 1]) : undefined;
  let first = end,
    size = 0;
  for (let i = end - 1; i > user && i >= prior; i--) {
    const row = history[i];
    if (request && i < end - 1 && investigation(row) !== request) request = undefined;
    if (!row?.parts.some((p) => p.type === 'tool')) continue;
    // 回查是为了对照刚取得的证据。两条小批次可同投一次，下一步照常收回回查页。
    if (latestOnly && i < end - 1 && (!recall || i < end - 2)) break;
    if (i < end - 1 && !request && row.parts.some(oneStepEvidence)) break;
    size += bytes(
      row.parts.flatMap((p) =>
        p.type === 'tool'
          ? [
              p.state.input,
              p.state.status === 'completed' ? p.state.output : p.state.status === 'error' ? p.state.error : null,
            ]
          : [],
      ),
    );
    if (
      size >
        Math.min(
          i === end - 1 ? 131072 : 45000,
          limit * (i === end - 1 ? 0.6 : minimal || latestOnly ? (recall ? 0.18 : 0.12) : 0.33),
        ) ||
      i < end - (minimal ? 2 : 4)
    )
      break;
    first = i;
  }
  return Math.max(
    prior,
    first === user + 1 ||
      !history.slice(Math.max(user + 1, prior), end).some((m) => m.parts.some((p) => p.type === 'tool'))
      ? user
      : first,
  );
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
  const initial = priorWork(history, scope, prior, loop, false);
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
  const startMinimal = loop.count >= 8 || scope.reason === 'overflow';
  const initialTools = choose(startMinimal);
  // 只有精简后的工具集匹配上次账单时，校准可能使它比完整目录先越线。
  // 两种清单独立计量，取较高档位。未压缩对照不混入另一份清单的误差。
  let trigger = before.total;
  if (!startMinimal && sample && measured && measured.total > sample.after) {
    const candidate = wire.compose(original, initialTools);
    const error = drift(candidate);
    if (error > 0) trigger = Math.max(trigger, meter(wire, candidate, error).total);
  }
  const band = loop.count >= 8 ? 'stalled' : (scope.reason ?? inputBand(trigger, limit));
  const expire = history.slice(prior?.through ?? 0, -1).some((m) => m.parts.some(oneStepEvidence));
  const full = expire || scope.reset || (band !== 'normal' && band !== 'warm');
  const target = Math.floor(limit * RECOVERY_RATIO);
  let index: WindowIndexEntry[] = [];
  let state = prior;
  const rebuild = (minimal: boolean) => {
    const end = full
      ? cut(
          history,
          limit,
          minimal || band === 'emergency',
          prior?.through ?? 0,
          band === 'stalled' || band === 'overflow',
          scope.kind === 'assistant' && scope.temporary === true && !scope.reset && !!permitted?.has(inspectSession),
        )
      : 0;
    const advance =
      end > (prior?.through ?? 0)
        ? checkpoint(history, end, new Set(scope.users), hash, scope.generation, prior)
        : undefined;
    if (end > (prior?.through ?? 0) && !advance) throw new WindowError('source changed');
    state = advance?.state ?? prior;
    index = advance?.index ?? [];
    const pieces: ProjectionPiece[] = [];
    const retained = minimal
      ? { goals: 0, constraints: 0, corrections: 0, other: 0, receipts: 0, excerptBytes: 0 }
      : undefined;
    const text = priorWork(history, scope, state, loop, minimal, pieces, retained);
    const rows = withWork(wire, advance ? crop(wire, history, end, user) : wire.messages, text);
    const tools = minimal && !startMinimal ? choose(true) : initialTools;
    const body = wire.compose(rows, tools);
    return { body, after: meter(wire, body, drift(body)), text, tools, pieces, retained };
  };
  let minimal = startMinimal;
  let plan = rebuild(minimal);
  let attempts = full ? 1 : 0;
  // 第二轮直接收敛到最小工具集合和必要的协议尾部。已是最小请求时不重复重建。
  if (!minimal && full && plan.after.total > target && limit > 0) {
    minimal = true;
    attempts++;
    plan = rebuild(true);
  }
  const { after, tools, body, pieces } = plan;
  // P 已含估算安全量。不可约的最小请求超过回落目标时，再为下一步短回执留下独立空间。
  const stepReserve =
    full && after.total > target && limit > 0 ? Math.max(128, Math.min(1024, Math.ceil(limit / 100))) : 0;
  const reason =
    loop.count > 8 && loop.recovered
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
    ...(scope.summary &&
      pieces.some((p) => p.kind === 'summary') && {
        appliedDigest: hash([scope.summary.uptoMessageId, scope.summary.summaryText]),
      }),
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
    scanned: index.length,
    parts: state?.parts ?? 0,
    margin: after.margin,
    beforeMargin: before.margin,
    ...(stepReserve && { stepReserve }),
    ...(plan.retained && { retained: plan.retained }),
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
      : full && after.total > target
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
    index,
    state,
    calibrated: !!measured && sample?.toolDigest === window.toolDigest,
    progress: loop,
    tools: allowed.tools.map(nameOf).filter(Boolean),
    selected: tools.map(nameOf).filter(Boolean),
  };
}

/** 只传输有序来源坐标。长历史通过连续页恢复，不发送正文或历代索引。 */
export async function stageIndex(
  index: WindowIndexEntry[],
  upload: (page?: { page: number; entries: WindowIndexEntry[] }) => Promise<unknown>,
) {
  if (index.length <= 128 && bytes(index) <= 192 * 1024) return { index };
  const pages: WindowIndexEntry[][] = [];
  let current: WindowIndexEntry[] = [];
  let size = 2;
  for (const entry of index) {
    const n = bytes(entry) + 1;
    if (current.length && (current.length >= 128 || size + n > 192 * 1024)) {
      pages.push(current);
      current = [];
      size = 2;
    }
    current.push(entry);
    size += n;
  }
  if (current.length) pages.push(current);
  const resume = await upload();
  if (!object(resume) || typeof resume.next !== 'number' || !Number.isSafeInteger(resume.next) || resume.next < 0)
    throw new WindowError('missing source index cursor');
  const chain = pages.slice(0, resume.next).reduce((prior, entries) => hash([prior, entries]), '');
  const start = resume.next <= pages.length && chain === resume.chain ? resume.next : 0;
  for (let page = start; page < pages.length; page++) {
    const entries = pages[page];
    if (!entries) throw new WindowError('missing source page');
    const result = await upload({ page, entries });
    if (!object(result) || result.next !== page + 1) throw new WindowError('source page unconfirmed');
  }
  return { index: [], pages: pages.length };
}
