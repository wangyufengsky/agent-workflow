import { ASSISTANT_CONTINUATION_MAX_CHARS } from '@aw/shared';
import type { OpencodeClient, OpencodeModel } from '../opencode/index.ts';
import type { FixedPromptCost } from '../skills/index.ts';
import { CONTINUATION_RECENT_HEADING } from './assistant.continuation-context.ts';

const REPLY_RESERVE_TOKENS = 4096;
const UNKNOWN_CONTEXT_LIMIT = 16_384;

export async function continuationModel(
  opencode: Pick<OpencodeClient, 'listModels'>,
  directory: string,
  model: string | null,
  signal?: AbortSignal,
) {
  const models = await opencode.listModels(directory, signal);
  const key = model ?? models.defaultModel;
  return models.available.find((m) => `${m.providerId}/${m.modelId}` === key);
}

/** Metadata can be unavailable for a provider; use the fixed conservative limit in that case. */
export async function continuationBudget(
  opencode: Pick<OpencodeClient, 'listModels'>,
  directory: string,
  model: string | null,
  system: string,
  userText: string,
  fixed: FixedPromptCost = { tools: 0, protocol: 0, media: 0 },
  resolved?: OpencodeModel | null,
): Promise<number> {
  const selected = resolved === undefined ? await continuationModel(opencode, directory, model) : resolved;
  const limit = selected?.contextLimit ?? UNKNOWN_CONTEXT_LIMIT;
  // 输入限制与原有回复预留取更小值，避免从输入预算重复扣回复。正文沿用混合语言的保守字符估算。
  const input = Math.min(selected?.inputBudget ?? Infinity, limit - REPLY_RESERVE_TOKENS);
  // 无模型元数据时沿用原来的保守窗口。不能因估算值超过占位上限便丢掉整个历史交接。
  const tools = selected?.inputBudget !== undefined || selected?.contextLimit != null ? fixed.tools : 0;
  const cost = tools + fixed.protocol + fixed.media;
  return Math.max(0, Math.min(ASSISTANT_CONTINUATION_MAX_CHARS, input - cost - system.length - userText.length));
}

/** Keep whole quoted lines, prioritising recent history and preserving the historical-data warning. */
export function fitContinuation(text: string, budget: number): string {
  if (text.length <= budget) return text;
  const [earlier = '', recent = ''] = text.split(CONTINUATION_RECENT_HEADING);
  const [intro = '', ...facts] = earlier.split('\n');
  if (intro.length + CONTINUATION_RECENT_HEADING.length > budget) return '';
  let remaining = budget - intro.length - CONTINUATION_RECENT_HEADING.length;
  const keepRecent: string[] = [];
  for (const line of recent.split('\n').toReversed()) {
    if (line.length + 1 <= remaining) {
      keepRecent.unshift(line);
      remaining -= line.length + 1;
    }
  }
  const keepFacts: string[] = [];
  for (const line of facts) {
    if (line.length + 1 <= remaining) {
      keepFacts.push(line);
      remaining -= line.length + 1;
    }
  }
  return `${intro}${keepFacts.length ? `\n${keepFacts.join('\n')}` : ''}${CONTINUATION_RECENT_HEADING}${keepRecent.join('\n')}`;
}
