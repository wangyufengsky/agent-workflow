import { DeckStatus, KnowledgeTurnStatus } from '@aw/shared';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { expect, it } from 'vitest';
import { deckQuery, refreshDecks } from '../ppt/ppt.queries.ts';
import { knowledgeConversationQuery, refreshKnowledge } from './knowledge.queries.ts';

it.each([
  {
    name: '问答',
    queryKey: knowledgeConversationQuery('question').queryKey,
    refresh: refreshKnowledge,
    pending: KnowledgeTurnStatus.Researching,
    completed: KnowledgeTurnStatus.Answered,
  },
  {
    name: 'PPT',
    queryKey: deckQuery('deck').queryKey,
    refresh: refreshDecks,
    pending: DeckStatus.Generating,
    completed: DeckStatus.Ready,
  },
])('$name 完成通知先于详情首读返回时，仍显示已完成的结果', async ({ queryKey, refresh, pending, completed }) => {
  const client = new QueryClient();
  const first = Promise.withResolvers<string>();
  let response = first.promise;
  const detail = new QueryObserver(client, { queryKey, queryFn: () => response });
  const unsubscribe = detail.subscribe(() => {});
  try {
    response = Promise.resolve(completed);
    const refreshed = refresh(client);
    first.resolve(pending);
    await refreshed;
    expect(detail.getCurrentResult().data).toBe(completed);
  } finally {
    unsubscribe();
    client.clear();
  }
});
