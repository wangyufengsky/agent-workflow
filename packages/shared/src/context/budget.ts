import type { ContextToolSizes } from '../contracts/api/context.ts';
import { DEFAULT_BYTES_PER_TOKEN, MAX_BYTES_PER_TOKEN, MIN_BYTES_PER_TOKEN } from './limits.ts';
import { hasModelContent, hasModelPart, type Messages } from './messages.ts';

export { DEFAULT_BYTES_PER_TOKEN, SOFT_BUDGET_RATIO } from './limits.ts';
export const SUMMARY_LABEL = '[AW prior work]\n';
export const IMAGE_TOKEN_ESTIMATE = 2048;
const outputReserveFor = (limit?: number | null) => Math.min(limit && limit > 0 ? limit : 8_192, 32_000);
const encoder = new TextEncoder();
export const bytes = (value: unknown) => encoder.encode(JSON.stringify(value)).length;
// 两个非空 JSON 数组拼接时用一个逗号替换相邻的 ] 和 [。受限项本身是增量。
const joinedBytes = (left: number, right: number) => left + right - (left && right ? 1 : 0);
/** 定义、协议包装和已筛选的原生工具计入同一项，外部直连单计。旧回执只用于补估未知外部成本。 */
export function toolCost(sizes: ContextToolSizes, rate: number, externalEstimate = 0) {
  const app = sizes.toolBytes + sizes.wrapperBytes + (sizes.restrictedToolBytes ?? 0);
  const direct = joinedBytes(app, sizes.nativeToolBytes ?? 0);
  const knownBytes = joinedBytes(direct, sizes.externalToolBytes ?? 0);
  const toolTokens = Math.ceil(direct / rate);
  const externalTokens =
    sizes.externalToolBytes === undefined ? externalEstimate : Math.ceil(knownBytes / rate) - toolTokens;
  return { knownBytes, toolTokens, externalTokens, total: toolTokens + externalTokens };
}

export function modelInputBudget(
  limit: { context: number; output: number; input?: number },
  outputReserve = outputReserveFor(limit.output),
) {
  const input = limit.input !== undefined && limit.input > 0 ? limit.input : limit.context;
  return limit.context > 0 ? Math.max(0, Math.min(input, limit.context - outputReserve)) : null;
}

export function compactionBudget(
  contextLimit?: number | null,
  outputLimit?: number | null,
  inputBudget?: number | null,
) {
  const context = contextLimit && contextLimit > 0 ? contextLimit : 128_000;
  const outputReserve = outputReserveFor(outputLimit);
  const compactionReserve = Math.min(20_000, Math.floor(context * 0.15));
  const input = Math.min(context - outputReserve, inputBudget ?? Infinity);
  return {
    outputReserve,
    compactionReserve,
    usableContext: Math.max(8_000, Math.min(context - outputReserve - compactionReserve, Math.floor(input * 0.9))),
  };
}

export const estimatedTokens = (messages: Messages) => Math.ceil(historyBytes(messages) / DEFAULT_BYTES_PER_TOKEN);

export function billedInput(info: Messages[number]['info'] | undefined, since?: number) {
  if (info?.role !== 'assistant' || info.error || info.summary || info.time.completed === undefined) return null;
  if (since !== undefined && info.time.completed <= since) return null;
  return info.tokens.input + info.tokens.cache.read + info.tokens.cache.write;
}

export type PreviousInput =
  | { lastToolInput: string | null }
  | {
      anchor: string | null;
      size: ReturnType<typeof historySize>;
      ratio: number;
      toolDelta?: number;
    };

/** 已完成的回复只计量了上次发送的输入。新增工具结果、追问和本次释放的旧输出按差量计入。 */
export function isOverflow(
  messages: Messages,
  usableContext: number,
  since?: number,
  previous?: PreviousInput,
  fixedInput = 0,
) {
  const last = messages.findLastIndex(
    ({ info }) => info.role === 'assistant' && !info.error && !info.summary && info.time.completed !== undefined,
  );
  const reply = messages[last]?.info;
  const user = messages.findLast(({ info }) => info.role === 'user')?.info;
  // 旧账单含当时的工具。重启后只有回执对应这条回复的上一份输入，才能沿用同一组定义的实测。
  const cold = !previous || 'lastToolInput' in previous;
  const changed =
    (cold && previous && previous.lastToolInput !== messages[last - 1]?.info.id) ||
    (user?.role === 'user' &&
      reply?.role === 'assistant' &&
      ((user.model && (user.model.providerID !== reply.providerID || user.model.modelID !== reply.modelID)) ||
        (cold && user.id !== reply.parentID && 'agent' in reply && reply.agent !== user.agent)));
  const used = changed ? null : billedInput(reply, since);
  if (used === null) return estimatedTokens(messages) + fixedInput >= usableContext;
  // OpenCode 只拼接当前请求的 user.system，手选的指南等随轮次替换，既不是历史正文也不能整段重复扣除。
  const prior =
    reply?.role === 'assistant' && user?.role === 'user' && user.id !== reply.parentID
      ? messages.findLast(({ info }) => info.id === reply.parentID)?.info
      : undefined;
  const systemDelta =
    prior?.role === 'user' && user?.role === 'user' && prior.system !== user.system
      ? bytes(user.system ?? '') - bytes(prior.system ?? '')
      : 0;
  if (cold) {
    // 账单只度量上次发送的输入。最后一条回复、同一步的工具结果和截图在下一请求才进入上下文。
    const added = messages.slice(last);
    return used + Math.ceil((historyBytes(added) + systemDelta) / DEFAULT_BYTES_PER_TOKEN) >= usableContext;
  }
  const size = historySize(messages);
  const delta =
    Math.ceil((size.text - previous.size.text + systemDelta) / previous.ratio) + size.media - previous.size.media;
  return used + delta + (previous.toolDelta ?? 0) >= usableContext;
}

export type Sample = { bytes: number; tokens: number };
/** 外部 MCP 定义在相邻轮次固定；相邻实测的差分消去这项未知常数。 */
export function calibrate(sample: Sample, previous: Sample | undefined, external: boolean): number | undefined {
  const size = external ? sample.bytes - (previous?.bytes ?? sample.bytes) : sample.bytes;
  const tokens = external ? sample.tokens - (previous?.tokens ?? sample.tokens) : Math.max(1, sample.tokens);
  if ((external && Math.abs(size) < 3000) || tokens === 0 || size / tokens <= 0) return undefined;
  return Math.max(MIN_BYTES_PER_TOKEN, Math.min(MAX_BYTES_PER_TOKEN, size / tokens));
}
export function historySize(messages: Messages) {
  let dialogue = 0,
    toolOutput = 0,
    summary = 0,
    media = 0;
  function fileSize(file: Extract<Messages[number]['parts'][number], { type: 'file' }>) {
    if (!file.mime.startsWith('image/')) return bytes(file);
    media += IMAGE_TOKEN_ESTIMATE;
    return bytes({ ...file, url: '' });
  }
  for (const message of messages) {
    if (!hasModelContent(message)) continue;
    const { info, parts } = message;
    dialogue += bytes(info.role);
    for (const p of parts) {
      if (!hasModelPart(info.role, p)) continue;
      if (p.type === 'tool' && p.state.status === 'completed') {
        dialogue += bytes([p.tool, p.callID, p.state.input, p.metadata]);
        toolOutput += bytes(p.state.output);
        for (const file of p.state.attachments ?? []) dialogue += fileSize(file);
      } else if (p.type === 'text' && ((info.role === 'assistant' && info.summary) || p.text.startsWith(SUMMARY_LABEL)))
        summary += bytes(p);
      else dialogue += p.type === 'file' ? fileSize(p) : bytes(p);
    }
  }
  return { dialogue, toolOutput, summary, media, text: dialogue + toolOutput + summary };
}
export function historyBytes(messages: Messages) {
  const size = historySize(messages);
  return size.text + size.media * DEFAULT_BYTES_PER_TOKEN;
}
