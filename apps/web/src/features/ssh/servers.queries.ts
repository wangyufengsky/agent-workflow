import { listSshServersOp } from '@aw/shared';
import { queryOptions } from '@tanstack/react-query';
import { callOperation } from '../../api/client.ts';
import { queryKeys } from '../../api/query-keys.ts';

export const serversQuery = queryOptions({
  queryKey: queryKeys.ssh,
  queryFn: () => callOperation(listSshServersOp, {}),
});
