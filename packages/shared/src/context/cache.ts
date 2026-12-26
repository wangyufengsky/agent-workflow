// 插件与服务端共用同一套取值和账单口径。插件运行时不加载契约解析器。
export const CacheMissReason = {
  FirstTurn: 'first_turn',
  ModelChanged: 'model_changed',
  SystemChanged: 'system_changed',
  ToolsChanged: 'tools_changed',
  Compacted: 'compacted',
  Stable: 'stable',
} as const;
export type CacheMissReason = (typeof CacheMissReason)[keyof typeof CacheMissReason];

export function cacheUsage(inputTokens: number, cacheRead: number, cacheWrite: number) {
  const total = inputTokens + cacheRead + cacheWrite;
  return { inputTokens, cacheRead, cacheWrite, cacheHitRate: total === 0 ? null : cacheRead / total };
}
