import {
  countInboxOp,
  dismissInboxOp,
  type InboxItemDTO,
  type ListInboxQuery,
  listInboxOp,
  resolveInboxOp,
} from '@aw/shared';
import {
  infiniteQueryOptions,
  type QueryClient,
  queryOptions,
  useIsMutating,
  useMutation,
  useQueryClient,
} from '@tanstack/react-query';
import type { z } from 'zod';
import { callOperation } from '../../api/client.ts';
import { queryKeys } from '../../api/query-keys.ts';
import { useTextDraft } from '../../state/use-text-draft.ts';

/** `blocking`: only the items holding something up (true) or only the deliveries (false), filtered by the server. */
export type InboxFilter = Pick<ListInboxQuery, 'status' | 'taskId' | 'attemptId' | 'blocking'>;

export const inboxQuery = (filter: InboxFilter) =>
  queryOptions({
    queryKey: queryKeys.inboxList(filter),
    queryFn: async () => (await callOperation(listInboxOp, { ...filter })).items,
  });

/** The first page is asked for without a cursor. */
const FIRST_PAGE = '';

/** Every loaded page (11 §1 pagination), for the inbox page's「加载更多」. */
export const inboxPagesQuery = (filter: InboxFilter) =>
  infiniteQueryOptions({
    queryKey: queryKeys.inboxPages(filter),
    queryFn: ({ pageParam }) =>
      callOperation(listInboxOp, { ...filter, ...(pageParam === FIRST_PAGE ? {} : { cursor: pageParam }) }),
    initialPageParam: FIRST_PAGE,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });

export const inboxCountQuery = queryOptions({
  queryKey: queryKeys.inboxCount,
  queryFn: async () => (await callOperation(countInboxOp, {})).blocking,
});

/** SSE `inbox.updated`: the badge count comes with the event; lists refetch. */
export async function updateInbox(qc: QueryClient, blockingCount: number): Promise<void> {
  qc.setQueryData(queryKeys.inboxCount, blockingCount);
  const queryKey = [...queryKeys.inbox, 'list'];
  // 首次读取尚无缓存数据时，失效操作会复用在途请求。先取消旧快照，才能读取事件之后的列表。
  await qc.cancelQueries({ queryKey, predicate: (query) => query.state.data === undefined });
  await qc.invalidateQueries({ queryKey });
}

/** Resolving or dismissing changes the item, its task and possibly its node; their SSE events refresh the rest. */
function useInboxMutation<I>(run: (input: I) => Promise<InboxItemDTO>, mutationKey?: readonly string[]) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: run,
    ...(mutationKey && { mutationKey }),
    onSuccess: async (item) => {
      if (item.taskId !== null) await queryClient.invalidateQueries({ queryKey: queryKeys.task(item.taskId) });
    },
  });
}

export type InboxResponse = z.input<typeof resolveInboxOp.input>['response'];

const resolve = (input: { id: string; response: InboxResponse }) => callOperation(resolveInboxOp, input);
export const useResolveInbox = () => useInboxMutation(resolve);

// 同一问题可同时显示在消息、任务和待处理里，提交中的各个入口共同等待这一次请求。
export function useQuestionReply(id: string, initial = '') {
  const [answer, setAnswer] = useTextDraft('question:' + id, initial);
  const mutationKey = ['inbox', 'answer', id];
  const mutation = useInboxMutation(resolve, mutationKey);
  const pending = useIsMutating({ mutationKey }) > 0;
  return {
    answer,
    setAnswer,
    pending,
    submitted: mutation.isSuccess,
    error: mutation.error,
    reply: (response: InboxResponse) => {
      if (!pending) mutation.mutate({ id, response });
    },
  };
}
export const useDismissInbox = () => useInboxMutation((id: string) => callOperation(dismissInboxOp, { id }));
