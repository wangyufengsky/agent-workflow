import {
  API_PREFIX,
  type AssistantConfirmationDTO,
  type AssistantConversationDTO,
  abortAssistantOp,
  assistantHistoryPageSchema,
  bindAssistantPreviewOp,
  cancelAssistantCallOp,
  confirmAssistantCallOp,
  createAssistantMemoryOp,
  createConversationOp,
  deleteConversationOp,
  ErrorCode,
  errorResponseSchema,
  getAssistantTodosOp,
  listAssistantFilesOp,
  listConfirmationsOp,
  listConversationsOp,
  type ModelEffort,
  type PermissionDecision,
  previewAssistantFileOp,
  replyAssistantPermissionOp,
  type SendAssistantMessageRequest,
  sendAssistantMessageOp,
  setConversationPermissionModeOp,
  type UpdateConversationRequest,
  updateConversationOp,
} from '@aw/shared';
import {
  type QueryClient,
  queryOptions,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import { useId, useMemo } from 'react';
import { ApiError, apiToken, callOperation, getJson } from '../../api/client.ts';
import { queryKeys } from '../../api/query-keys.ts';
import { refreshServerQueries } from '../../api/refresh-server-queries.ts';
import { ROUTES } from '../../app/routes.ts';
import { useUiStore } from '../../state/ui.store.ts';
import {
  liveTranscriptQuery,
  partStartTimes,
  type TranscriptSource,
  transcriptEntries,
} from '../attempts/attempt.queries.ts';

/** 与界面绑定更新串行：首次消息一定在它的当前预览关联写入后发送。 */
export const PREVIEW_BINDING_SCOPE = { id: 'assistant-preview-binding' };
export const useBindPreview = () =>
  useMutation({
    scope: PREVIEW_BINDING_SCOPE,
    mutationFn: (input: import('zod').input<typeof bindAssistantPreviewOp.input>) =>
      callOperation(bindAssistantPreviewOp, input),
  });

export const conversationsQuery = queryOptions({
  queryKey: queryKeys.assistantConversations,
  queryFn: async () => (await callOperation(listConversationsOp, {})).items,
});

export const assistantTodosQuery = (id: string) =>
  queryOptions({
    queryKey: queryKeys.assistantTodos(id),
    queryFn: () => callOperation(getAssistantTodosOp, { id }),
  });

export const confirmationsQuery = (id: string) =>
  queryOptions({
    queryKey: queryKeys.assistantConfirmations(id),
    queryFn: async () => (await callOperation(listConfirmationsOp, { id })).items,
  });

export const assistantFilesQuery = (id: string) =>
  queryOptions({
    queryKey: queryKeys.assistantFiles(id),
    queryFn: async () => (await callOperation(listAssistantFilesOp, { id })).items,
  });

export const assistantFilePreviewQuery = (id: string, path: string, sheet: string | undefined) =>
  queryOptions({
    queryKey: queryKeys.assistantFilePreview(id, path, sheet),
    queryFn: () => callOperation(previewAssistantFileOp, { id, path, ...(sheet === undefined ? {} : { sheet }) }),
  });

export const assistantFileUrl = (id: string, path: string) =>
  `${API_PREFIX}/assistant/conversations/${encodeURIComponent(id)}/files/raw?path=${encodeURIComponent(path)}`;

/** A file the assistant wrote, as bytes to save (39 §8.2). */
export async function fetchAssistantFile(id: string, path: string): Promise<Uint8Array> {
  const res = await fetch(assistantFileUrl(id, path), { headers: { Authorization: `Bearer ${apiToken()}` } });
  if (!res.ok) throw new ApiError(res.status, errorResponseSchema.parse(await res.json()).error);
  return new Uint8Array(await res.arrayBuffer());
}

export const conversationTranscript = (id: string): TranscriptSource => ({
  key: queryKeys.assistantTranscript(id),
  liveKey: queryKeys.assistantTranscriptLive(id),
  url: `${API_PREFIX}/assistant/conversations/${encodeURIComponent(id)}/history`,
});

/** 历史向前翻页，实时消息仍按 seq 接在文件快照之后。关闭聊天时释放已展开的旧页。 */
export function useAssistantHistory(id: string) {
  const source = conversationTranscript(id);
  const viewId = useId();
  const pages = useInfiniteQuery({
    // 每次打开只读最新一页。上一视图关闭时，其缓存可能仍在请求或等待回收。
    queryKey: [...source.key, viewId],
    gcTime: 0,
    initialPageParam: null as number | null,
    queryFn: ({ pageParam }) =>
      getJson(pageParam === null ? source.url : `${source.url}?before=${pageParam}`, assistantHistoryPageSchema),
    getNextPageParam: (oldest) => oldest.before,
  });
  const live = useQuery(liveTranscriptQuery(source));
  const entries = useMemo(
    () => (pages.data === undefined ? [] : transcriptEntries([...pages.data.pages].reverse(), live.data ?? [])),
    [pages.data, live.data],
  );
  const partStarts = useMemo(
    () =>
      pages.data === undefined
        ? new Map<string, number>()
        : partStartTimes([...pages.data.pages].reverse(), live.data ?? []),
    [pages.data, live.data],
  );
  return { pages, entries, partStarts };
}

/**
 * SSE and mutations: a conversation's new state replaces it in the list, newest first. As with confirmations, a read
 * in flight is cancelled and repeated: answered before the change, it would bring back a conversation that is still
 * `busy` and the panel would keep waiting.
 */
export async function updateConversation(qc: QueryClient, conversation: AssistantConversationDTO): Promise<void> {
  const key = queryKeys.assistantConversations;
  await qc.cancelQueries({ queryKey: key, exact: true });
  qc.setQueryData<AssistantConversationDTO[]>(key, (old) =>
    old === undefined
      ? old
      : [conversation, ...old.filter((c) => c.id !== conversation.id)].sort((a, b) => b.updatedAt - a.updatedAt),
  );
  await Promise.all([
    qc.invalidateQueries({ queryKey: key, exact: true }),
    qc.invalidateQueries({ queryKey: ['context', 'assistant', conversation.id] }),
    // 轮次终态可能先于最后一批工具事件到达，不能复用写入前发出的首读。
    !conversation.busy && refreshServerQueries(qc, queryKeys.assistantTodos(conversation.id)),
    // 同一轮的后续覆盖或删除不再发卡，轮末按实际目录更新大小、移除状态与已打开的预览。
    !conversation.busy && refreshServerQueries(qc, queryKeys.assistantFiles(conversation.id)),
    !conversation.busy &&
      !conversation.workspace &&
      refreshServerQueries(qc, ['workspace', conversation.id, 'conversation', 'file']),
    conversation.workspace && qc.invalidateQueries({ queryKey: ['workspace', conversation.id] }),
  ]);
}

/**
 * SSE and mutations: a confirmation card changed (created, confirmed, ran, cancelled). A read still in flight was
 * answered before the change and would overwrite it (the card of a just-sent message never showed), so it is
 * cancelled and the list read again, as `updateTask` does.
 */
export async function updateConfirmation(qc: QueryClient, confirmation: AssistantConfirmationDTO): Promise<void> {
  const key = queryKeys.assistantConfirmations(confirmation.conversationId);
  await qc.cancelQueries({ queryKey: key, exact: true });
  qc.setQueryData<AssistantConfirmationDTO[]>(key, (old) =>
    old === undefined
      ? old
      : [...old.filter((c) => c.id !== confirmation.id), confirmation].sort((a, b) => a.createdAt - b.createdAt),
  );
  await qc.invalidateQueries({ queryKey: key, exact: true });
  await qc.invalidateQueries({ queryKey: queryKeys.assistantConversations, exact: true });
  if (confirmation.operationId === createAssistantMemoryOp.id && confirmation.result?.ok)
    await qc.invalidateQueries({ queryKey: queryKeys.assistantMemories });
}

export function useSetConversationPermission() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: { id: string; permissionMode: import('@aw/shared').PermissionMode }) =>
      callOperation(setConversationPermissionModeOp, input),
    onSuccess: (c) => updateConversation(client, c),
  });
}
export function useUpdateConversation() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateConversationRequest) => callOperation(updateConversationOp, input),
    onSuccess: (c) => updateConversation(client, c),
  });
}
export function useCreateConversation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (
      input:
        | {
            title?: string;
            projectId?: string | null;
            modelPreference?: ModelEffort | null;
            permissionMode?: import('@aw/shared').PermissionMode;
          }
        | undefined,
    ) => callOperation(createConversationOp, input ?? {}),
    onSuccess: (c) => updateConversation(queryClient, c),
  });
}

// The conversation's busy state and permission requests arrive in order over SSE (`assistant.updated`). These
// responses are not written to the cache: one can arrive after the event saying the turn already ended.
type PendingMessage = Omit<SendAssistantMessageRequest, 'id'> & {
  id: string | (() => Promise<string>);
  onAccepted?: (target: AssistantConversationDTO) => void;
};
export function useSendMessage(draftId?: string) {
  const bind = useBindPreview();
  return useMutation({
    // 发送后立刻收起侧栏，组件级回调会被卸载。已接受消息的草稿清理须跟随请求完成。
    mutationKey: [...queryKeys.assistantSend, draftId],
    onSuccess: (conversation, input) => input.onAccepted?.(conversation),
    mutationFn: async ({ id: recipient, onAccepted: _, ...input }: PendingMessage) => {
      const preview = useUiStore.getState().activePreview;
      const id = typeof recipient === 'string' ? recipient : await recipient();
      const before = useUiStore.getState();
      let changed = preview !== before.activePreview;
      // 连续离开再返回也算切换：旧消息不能借等待中的关联重新获得页面。
      const unsubscribe = useUiStore.subscribe((state) => {
        if (state.activePreview !== before.activePreview || state.activeConversationId !== before.activeConversationId)
          changed = true;
      });
      try {
        if (!changed) await bind.mutateAsync({ id, preview });
        if (changed)
          throw new ApiError(409, {
            code: ErrorCode.AssistantContextChanged,
            message: 'The preview or conversation changed before the message was sent',
          });
        return callOperation(sendAssistantMessageOp, { id, ...input });
      } finally {
        unsubscribe();
      }
    },
  });
}
export const useAbortAssistant = () =>
  useMutation({ mutationFn: (id: string) => callOperation(abortAssistantOp, { id }) });
export const useReplyAssistantPermission = () =>
  useMutation({
    mutationFn: (input: { id: string; permissionId: string; reply: PermissionDecision }) =>
      callOperation(replyAssistantPermissionOp, input),
  });

export function useDeleteConversation() {
  const router = useRouter();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => callOperation(deleteConversationOp, { id }),
    onSuccess: (_void, id) => {
      // 清缓存会卸载会话行。删除后的路由与当前选中项由本次请求处理。
      if (useUiStore.getState().activeConversationId === id) useUiStore.getState().setActiveConversation(null);
      const { pathname, search } = router.state.location;
      if (pathname === ROUTES.home && search.conversation === id)
        void router.navigate({ to: ROUTES.home, search: { assistant: true }, replace: true });
      queryClient.setQueryData<AssistantConversationDTO[]>(queryKeys.assistantConversations, (old) =>
        old?.filter((c) => c.id !== id),
      );
      void queryClient.invalidateQueries({ queryKey: ['assistant-transfers'] });
      void queryClient.invalidateQueries({ queryKey: ['collaboration-source'] });
      void queryClient.invalidateQueries({ queryKey: ['collaboration-search'] });
      queryClient.removeQueries({ queryKey: ['assistant', id] });
    },
  });
}

function useConfirmationMutation<I>(fn: (input: I) => Promise<AssistantConfirmationDTO>) {
  const queryClient = useQueryClient();
  return useMutation({ mutationFn: fn, onSuccess: (c) => updateConfirmation(queryClient, c) });
}

export const useConfirmCall = () =>
  useConfirmationMutation((input: { id: string; alwaysAllow: boolean }) =>
    callOperation(confirmAssistantCallOp, input.alwaysAllow ? input : { id: input.id }),
  );
export const useCancelCall = () =>
  useConfirmationMutation((id: string) => callOperation(cancelAssistantCallOp, { id }));
