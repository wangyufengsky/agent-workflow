import { type ContextDetailDTO, compactAssistantOp, getAssistantContextOp } from '@aw/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { callOperation } from '../../api/client.ts';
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

export function useCompact() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      await callOperation(compactAssistantOp, { id });
      const queryKey = ['context', 'assistant', id];
      await client.invalidateQueries({ queryKey, refetchType: 'none' });
      const data = await client.fetchQuery({
        queryKey,
        queryFn: () => callOperation(getAssistantContextOp, { id }),
        staleTime: 0,
      });
      return report(data);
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
