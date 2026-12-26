import type { ProjectionReceipt } from '../contracts/api/context.ts';
import { estimatedTokens, isOverflow, type PreviousInput, SUMMARY_LABEL } from './budget.ts';
import { type Compaction, prune } from './compaction.ts';
import { hasModelContent, type Messages } from './messages.ts';

export {
  billedInput,
  bytes,
  calibrate,
  compactionBudget,
  DEFAULT_BYTES_PER_TOKEN,
  estimatedTokens,
  historyBytes,
  historySize,
  IMAGE_TOKEN_ESTIMATE,
  isOverflow,
  modelInputBudget,
  type Sample,
  SOFT_BUDGET_RATIO,
  SUMMARY_LABEL,
  toolCost,
} from './budget.ts';
export { CacheMissReason, cacheUsage } from './cache.ts';
export { type Compaction, prune, referenceText, selectCompactionBoundary } from './compaction.ts';
export { MAX_SUMMARY_CHARS } from './limits.ts';
export { activeWindow, hasModelContent, hasModelPart, MESSAGE_ABORTED_ERROR, type Messages } from './messages.ts';

export function requestRecallTool(tool: string | undefined, tools: Record<string, boolean> | undefined) {
  return tool && tools?.[tool] !== false ? tool : undefined;
}

/** 首条可见消息必须是用户。保留段从用户开始时，用一问一答承载交接。 */
export function filterCompacted(messages: Messages, compaction?: Omit<Compaction, 'createdAt'>): Messages {
  if (!compaction) return messages;
  const end = messages.findIndex((m) => m.info.id === compaction.boundaryMessageId);
  const anchor = messages[end];
  if (!anchor) return messages;
  const tail = messages.slice(end + 1);
  const user = messages.findLast((m) => m.info.role === 'user')?.info;
  if (user?.role !== 'user') return messages;
  const { id, sessionID, time } = anchor.info;
  const { agent, model } = user;
  const paired = tail.find(hasModelContent)?.info.role === 'user';
  const userId = paired ? `msg_${compaction.id}` : id;
  const text = SUMMARY_LABEL + compaction.summaryText;
  const prompt: Messages[number] = {
    info: { id: userId, sessionID, role: 'user', agent, model, time: { created: time.created } },
    parts: [
      {
        type: 'text',
        sessionID,
        messageID: userId,
        id: `prt_${compaction.id}_user`,
        text: paired ? 'Continue from the handoff summary below.' : text,
      },
    ],
  };
  if (!paired) return [prompt, ...tail];
  const summary: Messages[number] = {
    info: {
      id,
      sessionID,
      role: 'assistant',
      agent,
      mode: agent,
      modelID: model.modelID,
      providerID: model.providerID,
      time: { created: time.created, completed: time.created },
      parentID: userId,
      path: { cwd: '', root: '' },
      summary: true,
      finish: 'stop',
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts: [{ type: 'text', sessionID, messageID: id, id: `prt_${compaction.id}`, text }],
  };
  return [prompt, summary, ...tail];
}

/** 发送和重建共用同一投影，回执只记录实际留下的消息及被裁掉的原文坐标。 */
export function projectWindow(
  messages: Messages,
  usable: number,
  recallTool?: string,
  compaction?: Compaction,
  previous?: PreviousInput,
  fixedInput = 0,
) {
  const base = filterCompacted(messages, compaction);
  const anchor = base !== messages && compaction ? compaction.boundaryMessageId : null;
  // V1 把保留尾段移到原生摘要之后，尾段里的旧账单不能再次触发压缩。
  const native =
    anchor === null
      ? messages.findLast(({ info }) => info.role === 'assistant' && info.summary && info.finish && !info.error)?.info
      : undefined;
  const since =
    native?.role === 'assistant' ? native.time.completed : anchor === null ? undefined : compaction?.createdAt;
  const sent = previous && 'anchor' in previous && previous.anchor !== anchor ? { lastToolInput: null } : previous;
  // 固定输入本身已超过预留时，压缩再短的历史也无法达标。保留历史自身的压缩判断，交给提供方核实估算。
  const reserved = fixedInput < usable ? fixedInput : 0;
  const beforePrune = isOverflow(base, usable, since, sent, reserved);
  const projected = Number.isFinite(usable) ? prune(base, usable, recallTool, beforePrune) : base;
  // 裁剪只缩短输出。先前仍有余量时不再用全量估算覆盖真实账单。
  const overflow =
    beforePrune &&
    (projected === base ||
      (sent && 'size' in sent
        ? isOverflow(projected, usable, since, sent, reserved)
        : estimatedTokens(projected) + reserved >= usable));
  const boundary = anchor === null ? 0 : messages.findIndex((m) => m.info.id === anchor);
  const latestTool = projected.findLast((m) => m.parts.some((p) => p.type === 'tool'))?.info.id;
  const receipt: ProjectionReceipt = {
    sent: projected.filter(hasModelContent).map((m) => m.info.id),
    folded: projected.flatMap((m, i) => m.parts.filter((p, j) => p !== base[i]?.parts[j]).map((p) => p.id)),
    summarized: messages.slice(0, boundary).map((m) => m.info.id),
    anchor,
    summaryText: anchor && compaction ? compaction.summaryText : null,
    protected: projected.filter((m) => m.info.role === 'user' || m.info.id === latestTool).map((m) => m.info.id),
  };
  return { projected, receipt, overflow };
}
