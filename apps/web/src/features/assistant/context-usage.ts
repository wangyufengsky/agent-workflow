import type { ContextDetailDTO } from '@aw/shared';

/** 新摘要还没有对应的模型账单，工具和系统提示也要计入压缩后的预计占用。 */
export function contextUsage(data: ContextDetailDTO | undefined) {
  const estimated = !!data?.summary && data.measuredInput === null && data.messages.length > 0;
  const used = estimated ? (data.budget?.after ?? data.historyEstimate) : data?.measuredInput;
  const limit = data?.limit;
  const percent = used != null && limit ? Math.round((100 * used) / limit) : null;
  return { used, limit, percent, estimated };
}
