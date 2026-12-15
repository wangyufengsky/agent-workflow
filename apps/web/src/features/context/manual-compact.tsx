import { type ContextDetailDTO, compactAssistantOp, getAssistantContextOp } from '@aw/shared';
import { type QueryClient, useMutation, useQueryClient } from '@tanstack/react-query';
import { callOperation } from '../../api/client.ts';
import { refreshServerQueries } from '../../api/refresh-server-queries.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { DEV_COPY } from '../../copy/assistant-workbench.ts';
import { WINDOW_COPY as W } from '../../copy/context-window.ts';
import { SUMMARY_COPY as S } from '../../copy/summary.ts';

function report(data: ContextDetailDTO) {
  const state = data.management?.checkpoint;
  if (!data.management?.enabled) return DEV_COPY.compacted;
  if (data.management.events[0]?.reason === 'no_new_history') return W.empty;
  if (state?.stage === 'building') return W.queued;
  return state ? W.stage[state.stage] : W.noChange;
}

export async function readCompactResult(client: QueryClient, id: string, read: () => Promise<ContextDetailDTO>) {
  const queryKey = ['context', 'assistant', id];
  // 压缩完成事件可能早于 POST 返回。不能复用先前的读取，后续事件也可能取代本次刷新。
  await refreshServerQueries(client, queryKey);
  const state = client.getQueryState<ContextDetailDTO>(queryKey);
  if (state?.status === 'success' && state.data && !state.isInvalidated && state.fetchStatus === 'idle')
    return report(state.data);
  // 面板未打开或刷新仍在进行时单独读取结果，不回填缓存，不重发压缩命令。
  return report(await read());
}

export function useCompact() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      await callOperation(compactAssistantOp, { id });
      return readCompactResult(client, id, () => callOperation(getAssistantContextOp, { id }));
    },
  });
}

export function CompactButton({ id, data }: { id: string; data: ContextDetailDTO }) {
  const compact = useCompact();
  const disabled =
    data.manual === 'missing'
      ? S.manualEmpty
      : data.manual === 'offline'
        ? S.manualOffline
        : data.management?.checkpoint?.stage === 'building'
          ? W.queued
          : data.manual === 'ready'
            ? undefined
            : S.manualUnavailable;
  return (
    <>
      {compact.isError && <ErrorState error={compact.error} />}
      <span role="status">{compact.isPending ? W.pending : (disabled ?? compact.data)}</span>
      <Button
        pending={compact.isPending}
        disabled={!!disabled}
        title={disabled ?? W.help}
        onClick={() => compact.mutate(id)}
      >
        {W.manual}
      </Button>
    </>
  );
}
