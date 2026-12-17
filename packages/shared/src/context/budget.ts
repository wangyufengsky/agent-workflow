import { DEFAULT_BYTES_PER_TOKEN, MAX_BYTES_PER_TOKEN, MIN_BYTES_PER_TOKEN } from './limits.ts';
import type { Messages } from './messages.ts';

export { DEFAULT_BYTES_PER_TOKEN, SOFT_BUDGET_RATIO } from './limits.ts';
export const SUMMARY_LABEL = '[AW prior work]\n';
const IMAGE_TOKEN_ESTIMATE = 2048;
const encoder = new TextEncoder();
export const bytes = (value: unknown) => encoder.encode(JSON.stringify(value)).length;
export function modelInputBudget(
  limit: { context: number; output: number; input?: number },
  outputReserve = limit.output,
) {
  const input = limit.input !== undefined && limit.input > 0 ? limit.input : limit.context;
  return limit.context > 0 ? Math.max(0, Math.min(input, limit.context - outputReserve)) : null;
}

export function compactionBudget(contextLimit?: number | null, outputLimit?: number | null) {
  const context = contextLimit && contextLimit > 0 ? contextLimit : 128_000;
  const outputReserve = Math.min(outputLimit && outputLimit > 0 ? outputLimit : 8_192, 32_000);
  const compactionReserve = Math.min(20_000, Math.floor(context * 0.15));
  return {
    outputReserve,
    compactionReserve,
    usableContext: Math.max(8_000, context - outputReserve - compactionReserve),
  };
}

export const estimatedTokens = (messages: Messages) => Math.ceil(historyBytes(messages) / DEFAULT_BYTES_PER_TOKEN);

/** 已完成的回复才有真实账单。交接消息不继承原消息的计量。 */
export function isOverflow(messages: Messages, usableContext: number) {
  const reply = messages.findLast(
    ({ info }) => info.role === 'assistant' && !info.error && !info.summary && info.time.completed !== undefined,
  )?.info;
  const used =
    reply?.role === 'assistant' ? reply.tokens.input + reply.tokens.cache.read + reply.tokens.cache.write : 0;
  return (used > 0 ? used : estimatedTokens(messages)) >= usableContext;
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
  for (const { info, parts } of messages) {
    dialogue += bytes(info.role);
    for (const p of parts) {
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
