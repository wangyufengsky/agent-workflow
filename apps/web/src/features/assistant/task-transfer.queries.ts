import { listTaskTransfersOp, type TransferTargetInput, transferTargetOp } from '@aw/shared';
import { queryOptions } from '@tanstack/react-query';
import { callOperation } from '../../api/client.ts';
export const transfersQuery = queryOptions({
  queryKey: ['assistant-transfers'],
  queryFn: () => callOperation(listTaskTransfersOp, {}),
});
export const transferTargetQuery = (input: TransferTargetInput) =>
  queryOptions({
    queryKey: ['assistant-transfer-target', input],
    queryFn: () => callOperation(transferTargetOp, input),
    enabled: Boolean(input.id && input.projectId && input.workflowId),
  });
