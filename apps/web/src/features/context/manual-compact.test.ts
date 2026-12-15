import type { ContextDetailDTO } from '@aw/shared';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { expect, it } from 'vitest';
import { DEV_COPY } from '../../copy/assistant-workbench.ts';
import { WINDOW_COPY } from '../../copy/context-window.ts';
import { readCompactResult } from './manual-compact.tsx';

const queryKey = ['context', 'assistant', 'one'];
const detail: ContextDetailDTO = {
  reconstructed: false,
  budget: null,
  historyEstimate: 7,
  historyParts: { system: 0, tools: 0, dialogue: 7, toolOutput: 0, summary: 0, media: 0 },
  model: 'native',
  limit: 500,
  measuredInput: null,
  cacheRead: null,
  compactions: 1,
  compactionRequests: 1,
  managed: false,
  stopped: false,
  summary: null,
  folded: [],
  messages: [],
};

it('手动压缩完成时事件再次刷新详情，旧读晚到不覆盖新读，也不将取消读报成操作失败', async () => {
  const client = new QueryClient();
  const started = Promise.withResolvers<void>();
  const earlier = Promise.withResolvers<ContextDetailDTO>();
  const read = async () => {
    started.resolve();
    return earlier.promise;
  };
  const latest = { ...detail, compactions: 2 };
  client.setQueryData(queryKey, { ...detail, compactions: 0 });
  const observer = new QueryObserver(client, { queryKey, queryFn: read, staleTime: Infinity });
  const unsubscribe = observer.subscribe(() => {});
  try {
    // 第一个刷新在 POST 返回前已发出。压缩结果不能复用这个读请求。
    const refreshing = client.invalidateQueries({ queryKey });
    await started.promise;
    const result = readCompactResult(client, 'one', read);
    const check = expect(result).resolves.toBe(DEV_COPY.compacted);
    await Promise.resolve();
    observer.setOptions({ queryKey, queryFn: async () => latest, staleTime: Infinity });
    await client.invalidateQueries({ queryKey });
    earlier.resolve(detail);
    await Promise.all([check, refreshing]);
    expect(client.getQueryData(queryKey)).toEqual(latest);
  } finally {
    unsubscribe();
    client.clear();
  }
});

it('没有面板订阅时核对最新受管状态，不复用旧的原生结果，真实读取错误可见', async () => {
  const client = new QueryClient();
  client.setQueryData(queryKey, detail);
  try {
    const current = await readCompactResult(client, 'one', async () => ({
      ...detail,
      management: {
        enabled: true,
        preference: null,
        model: 'm',
        events: [],
        references: [],
        applied: false,
        legacy: false,
      },
    }));
    expect(current).toBe(WINDOW_COPY.noChange);
    await expect(
      readCompactResult(client, 'one', async () => {
        throw new Error('Offline');
      }),
    ).rejects.toThrow('Offline');
  } finally {
    client.clear();
  }
});
