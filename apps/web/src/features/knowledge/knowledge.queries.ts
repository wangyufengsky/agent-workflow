import {
  type AskKnowledgeRequest,
  askKnowledgeOp,
  deleteKnowledgeOp,
  followUpKnowledgeOp,
  getKnowledgeOp,
  getKnowledgeSourceOptionsOp,
  type KnowledgeConversationDTO,
  knowledgeCitationOp,
  listKnowledgeOp,
  type PermissionMode,
  setKnowledgePermissionModeOp,
  stopKnowledgeOp,
} from '@aw/shared';
import {
  infiniteQueryOptions,
  type QueryClient,
  queryOptions,
  useMutation,
  useQueryClient,
} from '@tanstack/react-query';
import { callOperation } from '../../api/client.ts';
import { queryKeys } from '../../api/query-keys.ts';
import { refreshServerQueries } from '../../api/refresh-server-queries.ts';

const FIRST_PAGE = '';

export const knowledgeSourceOptionsQuery = (projectId: string) =>
  queryOptions({
    queryKey: queryKeys.knowledgeSources(projectId),
    queryFn: () => callOperation(getKnowledgeSourceOptionsOp, { projectId }),
  });

export const knowledgeConversationQuery = (id: string) =>
  queryOptions({
    queryKey: queryKeys.knowledgeConversation(id),
    queryFn: () => callOperation(getKnowledgeOp, { id }),
  });

export const knowledgePagesQuery = (filter: { projectId?: string; query?: string }) =>
  infiniteQueryOptions({
    queryKey: queryKeys.knowledgePages(filter),
    queryFn: ({ pageParam }) =>
      callOperation(listKnowledgeOp, { ...filter, ...(pageParam === FIRST_PAGE ? {} : { cursor: pageParam }) }),
    initialPageParam: FIRST_PAGE,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });

export const citationQuery = (turnId: string, index: number) =>
  queryOptions({
    queryKey: queryKeys.knowledgeCitation(turnId, index),
    queryFn: () => callOperation(knowledgeCitationOp, { turnId, index }),
  });

/** SSE `knowledge.updated` and research attempts' updates: conversations and lists are read again. */
export const refreshKnowledge = (qc: QueryClient) => refreshServerQueries(qc, queryKeys.knowledge);

function useConversationMutation<I>(mutationFn: (input: I) => Promise<KnowledgeConversationDTO>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess: (conversation) => {
      queryClient.setQueryData(queryKeys.knowledgeConversation(conversation.id), conversation);
      return refreshKnowledge(queryClient);
    },
  });
}

export const useAskKnowledge = () =>
  useConversationMutation((input: AskKnowledgeRequest) => callOperation(askKnowledgeOp, input));
export const useFollowUp = () =>
  useConversationMutation(
    async ({
      onAccepted,
      ...input
    }: {
      id: string;
      question: string;
      model: string | null;
      onAccepted?: (() => void) | undefined;
    }) => {
      const conversation = await callOperation(followUpKnowledgeOp, input);
      onAccepted?.();
      return conversation;
    },
  );
export const useSetKnowledgePermissionMode = () =>
  useConversationMutation((input: { id: string; permissionMode: PermissionMode }) =>
    callOperation(setKnowledgePermissionModeOp, input),
  );
export const useStopKnowledge = () => useConversationMutation((id: string) => callOperation(stopKnowledgeOp, { id }));

export function useDeleteKnowledge() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => callOperation(deleteKnowledgeOp, { id }),
    onSuccess: () => refreshKnowledge(queryClient),
  });
}
