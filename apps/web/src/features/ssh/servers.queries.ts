import { listSelectedSshOp, listSshServersOp, type SshServerDTO, selectSshServerOp } from '@aw/shared';
import { queryOptions } from '@tanstack/react-query';
import { callOperation } from '../../api/client.ts';
import { queryKeys } from '../../api/query-keys.ts';

export const serversQuery = queryOptions({
  queryKey: queryKeys.ssh,
  queryFn: () => callOperation(listSshServersOp, {}),
});
export const selectionQuery = (conversationId: string) =>
  queryOptions({
    queryKey: queryKeys.sshSelection(conversationId),
    queryFn: () => callOperation(listSelectedSshOp, { conversationId }),
    enabled: !!conversationId,
  });
export function setSelected(
  conversationId: string,
  server: Pick<SshServerDTO, 'id' | 'connectionId'>,
  selected: boolean,
) {
  return callOperation(selectSshServerOp, {
    conversationId,
    serverId: server.id,
    connectionId: server.connectionId ?? undefined,
    selected,
  });
}
