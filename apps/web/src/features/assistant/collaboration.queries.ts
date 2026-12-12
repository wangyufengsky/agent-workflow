import { type CollaborationDTO, listCollaborationsOp, listDelegationsOp } from '@aw/shared';
import { type QueryClient, queryOptions } from '@tanstack/react-query';
import { callOperation } from '../../api/client.ts';
import { queryKeys } from '../../api/query-keys.ts';
import { refreshServerQueries } from '../../api/refresh-server-queries.ts';

export const collaborationsQuery = (id: string) =>
  queryOptions({
    queryKey: ['assistant', id, 'collaborations'],
    queryFn: () => callOperation(listCollaborationsOp, { id }),
    enabled: !!id,
  });
export const collaborationSearchQuery = (query: string) =>
  queryOptions({
    queryKey: ['collaboration-search', query],
    queryFn: () => callOperation(listCollaborationsOp, { query }),
    enabled: !!query,
  });
export const delegationsQuery = (id: string) =>
  queryOptions({
    queryKey: ['delegations', id],
    queryFn: () => callOperation(listDelegationsOp, { id }),
  });

/** 更新原会话或正在展示这个对象的摘要。首读尚未完成时仍要补读，不能让迟到的旧结果盖住事件。 */
export function refreshCollaborations(
  client: QueryClient,
  kind: Exclude<CollaborationDTO['kind'], 'delegation'> | 'conversation' | 'attempt',
  id: string,
) {
  const refresh: Promise<void>[] = [];
  for (const [key, data] of client.getQueriesData<{ items: CollaborationDTO[] }>({
    predicate: ({ queryKey }) => queryKey[0] === 'assistant' && queryKey[2] === 'collaborations',
  })) {
    const owner = key[1];
    const affected = data?.items.find((item) => {
      if (kind === 'conversation') return item.kind === 'delegation' && item.childId === id;
      if (kind === 'attempt') return 'attemptId' in item && item.attemptId === id;
      return item.kind === kind && item.id === id;
    });
    if (data && !affected && !(kind === 'conversation' && id === owner)) continue;
    refresh.push(refreshServerQueries(client, key));
    if (kind === 'conversation') refresh.push(refreshServerQueries(client, ['delegations', owner]));
    if (kind === 'attempt' && affected) {
      if (affected.kind === 'deck') refresh.push(refreshServerQueries(client, queryKeys.deck(affected.id)));
      if (affected.kind === 'knowledge_conversation')
        refresh.push(refreshServerQueries(client, queryKeys.knowledgeConversation(affected.id)));
    }
  }
  refresh.push(refreshServerQueries(client, ['collaboration-search']));
  return Promise.all(refresh);
}
