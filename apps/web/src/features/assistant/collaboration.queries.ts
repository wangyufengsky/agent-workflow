import { type CollaborationDTO, getDelegationChangesOp, listCollaborationsOp, listDelegationsOp } from '@aw/shared';
import { type QueryClient, queryOptions } from '@tanstack/react-query';
import { callOperation } from '../../api/client.ts';
import { queryKeys } from '../../api/query-keys.ts';
import { refreshServerQueries } from '../../api/refresh-server-queries.ts';

export const allCollaborationsQuery = queryOptions({
  queryKey: ['assistant', 'all-collaborations'],
  queryFn: () => callOperation(listCollaborationsOp, {}),
});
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
export const delegationChangesQuery = (parentId: string, delegationId: string) =>
  queryOptions({
    queryKey: ['delegations', parentId, delegationId, 'changes'] as const,
    queryFn: () => callOperation(getDelegationChangesOp, { id: parentId, delegationId }),
  });

/** 父子会话通知与合回结果可能同时到达。预览持有真实 Git 锁，取消界面请求并不会结束后端检查。
 * 复用在途读取，并在这些事件之后共同补读一次，避免旧预览长期盖住合回结果。 */
async function refreshDelegations(client: QueryClient, owner: string) {
  const { queryKey } = delegationsQuery(owner);
  await client.refetchQueries({ queryKey, type: 'active', fetchStatus: 'fetching' }, { cancelRefetch: false });
  await client.invalidateQueries({ queryKey }, { cancelRefetch: false });
}

/** 应用或丢弃隔离工作树后，同步刷新父会话差异侧栏、子会话工作树、委派与会话列表。 */
export function refreshDelegationWorktree(
  client: QueryClient,
  parentId: string,
  childId: string,
  appliedChanges = false,
) {
  const tasks = [
    refreshServerQueries(client, ['workspace', childId]),
    refreshServerQueries(client, queryKeys.assistantConversations),
    refreshCollaborations(client, 'conversation', parentId),
  ];
  if (appliedChanges) tasks.push(refreshServerQueries(client, ['workspace', parentId]));
  return Promise.all(tasks);
}

/** 更新原会话或正在展示这个对象的摘要。首读尚未完成时仍要补读，不能让迟到的旧结果盖住事件。 */
export function refreshCollaborations(
  client: QueryClient,
  kind: Exclude<CollaborationDTO['kind'], 'delegation'> | 'conversation' | 'attempt',
  id: string,
) {
  const matches = (item: CollaborationDTO) => {
    if (kind === 'conversation') return item.kind === 'delegation' && item.childId === id;
    // 批内任务更新沿用 task.updated。任务摘要不含批次 ID，已打开的批次一起核对进度。
    if (kind === 'task' && item.kind === 'batch') return true;
    if (kind === 'attempt') return 'attemptId' in item && item.attemptId === id;
    return item.kind === kind && item.id === id;
  };
  type Summary = { items: CollaborationDTO[] };
  const entries = client.getQueriesData<Summary>({
    predicate: ({ queryKey }) => queryKey[0] === 'assistant' && queryKey[2] === 'collaborations',
  });
  const refresh = entries.map(async ([key, data]) => {
    const owner = key[1];
    let affected = data?.items.find(matches);
    const related: Promise<void>[] = [];
    if (data && !affected && !(kind === 'conversation' && id === owner)) {
      // 新工作可能正在补入旧摘要。复用在途请求查明归属，同一窗口到达的多个事件共用一次后续读取。
      if (client.getQueryState(key)?.fetchStatus !== 'fetching') return;
      const filter = { queryKey: key, exact: true };
      await client.refetchQueries(filter, { cancelRefetch: false });
      affected = client.getQueryData<Summary>(key)?.items.find(matches);
      if (!affected) return;
      related.push(client.invalidateQueries(filter, { cancelRefetch: false }));
    } else related.push(refreshServerQueries(client, key));
    if (kind === 'conversation' && owner !== id && typeof owner === 'string')
      related.push(refreshDelegations(client, owner));
    if (kind === 'attempt' && affected) {
      if (affected.kind === 'git_review') related.push(refreshServerQueries(client, queryKeys.gitReview(affected.id)));
      if (affected.kind === 'design') related.push(refreshServerQueries(client, queryKeys.design(affected.id)));
      if (affected.kind === 'initiative') related.push(refreshServerQueries(client, queryKeys.initiative(affected.id)));
      if (affected.kind === 'deck') related.push(refreshServerQueries(client, queryKeys.deck(affected.id)));
      if (affected.kind === 'knowledge_conversation')
        related.push(refreshServerQueries(client, queryKeys.knowledgeConversation(affected.id)));
    }
    await Promise.all(related);
  });
  if (kind === 'conversation') refresh.push(refreshDelegations(client, id));
  // 专员来自单个会话的历史，不在全局列表和检索中。
  if (kind !== 'specialist') {
    refresh.push(refreshServerQueries(client, ['collaboration-search']));
    refresh.push(refreshServerQueries(client, ['assistant', 'all-collaborations']));
  }
  return Promise.all(refresh);
}
