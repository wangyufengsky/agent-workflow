import { DEFAULT_BYTES_PER_TOKEN } from './limits.ts';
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
  const input = limit.input ?? limit.context;
  if (
    !Number.isSafeInteger(limit.context) ||
    limit.context <= 0 ||
    !Number.isSafeInteger(input) ||
    input < 0 ||
    !Number.isSafeInteger(outputReserve) ||
    outputReserve < 0
  )
    return null;
  return Math.max(0, Math.min(input, limit.context - outputReserve));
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
      } else if (p.type === 'text' && info.role === 'assistant' && (info.summary || p.text.startsWith(SUMMARY_LABEL)))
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
