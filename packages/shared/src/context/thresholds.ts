import { SOFT_BUDGET_RATIO } from './limits.ts';
export const WARM_RATIO = 0.6;
export const RECOVERY_RATIO = 0.45;
export const FORCE_RATIO = 0.85;
export const EMERGENCY_RATIO = 0.92;
export function inputBand(total: number, limit: number) {
  if (total >= Math.ceil(limit * EMERGENCY_RATIO)) return 'emergency';
  if (total >= Math.ceil(limit * FORCE_RATIO)) return 'force';
  if (total >= Math.ceil(limit * SOFT_BUDGET_RATIO)) return 'compact';
  return total >= Math.ceil(limit * WARM_RATIO) ? 'warm' : 'normal';
}
export function windowMargin(estimate: number, observedError = 0) {
  // 按每三字节一 token 估算。至少预留 256 token，实测低估仅增加余量。
  return Math.max(256, Math.ceil(estimate * 0.125), Math.ceil(estimate * observedError));
}

export type UsageSample = {
  step: string;
  userId?: string | undefined;
  model: string;
  toolDigest: string;
  after: number;
  limit: number | null;
  route?: string | undefined;
};
/** 1.19.0 将 uncached input 与 cache.read/write 分开报告。只匹配紧随本步的真实响应。 */
export function billedStep(history: import('./messages.ts').Messages, sample: UsageSample) {
  const index = history.findLastIndex((m) => m.info.id === sample.step);
  const info = index >= 0 ? history[index + 1]?.info : undefined;
  if (
    info?.role !== 'assistant' ||
    info.parentID !== sample.userId ||
    info.error ||
    info.time.completed === undefined ||
    sample.model !== info.providerID + '/' + info.modelID ||
    !info.tokens
  )
    return;
  const { input, cache, output } = info.tokens;
  const total = input + (cache?.read ?? 0) + (cache?.write ?? 0);
  if (!Number.isSafeInteger(total) || total <= 0) return;
  return { total, input, output, cacheRead: cache?.read ?? 0, cacheWrite: cache?.write ?? 0 };
}
