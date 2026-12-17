import { listSessionTimersOp } from '@aw/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { callOperation } from '../../api/client.ts';
import { queryKeys } from '../../api/query-keys.ts';

export function useSessionTimers(conversationId?: string) {
  return useQuery({
    queryKey: [...queryKeys.sessionTimers, conversationId],
    queryFn: () => callOperation(listSessionTimersOp, { conversationId }),
  });
}

export function useTimerMutation<T, R>(mutationFn: (input: T) => Promise<R>) {
  const client = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess: () => client.invalidateQueries({ queryKey: queryKeys.sessionTimers }),
  });
}
