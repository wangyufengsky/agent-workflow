import {
  type AutomationChange,
  assistantAutomationOp,
  changeAssistantAutomationOp,
  changeSessionRuleOp,
  confirmAssistantCallOp,
  type RuleCommand,
  type RuleSpec,
  readSessionSourceOp,
  type SessionLink,
  sessionAccessOp,
  sessionRequestOp,
  sessionRequestsOp,
  sessionRuleRunsOp,
  sessionRulesOp,
} from '@aw/shared';
import {
  infiniteQueryOptions,
  type QueryClient,
  queryOptions,
  useMutation,
  useQueryClient,
} from '@tanstack/react-query';
import { useRef } from 'react';
import { callOperation } from '../../api/client.ts';
import { refreshServerQueries } from '../../api/refresh-server-queries.ts';

const key = (id: string) => ['conversation-work', id] as const;
export const accessQuery = (id: string) =>
  queryOptions({
    queryKey: [...key(id), 'access'],
    queryFn: async () => (await callOperation(sessionAccessOp, { id })).items,
    enabled: !!id,
  });
export const sessionsQuery = (id: string) =>
  infiniteQueryOptions({
    queryKey: [...key(id), 'requests'],
    initialPageParam: null as number | null,
    queryFn: ({ pageParam }) => callOperation(sessionRequestsOp, { id, before: pageParam ?? undefined }),
    getNextPageParam: (r) => r.next,
    enabled: !!id,
  });
export const requestQuery = (id: string, requestId: string) =>
  queryOptions({
    queryKey: [...key(id), 'request', requestId],
    queryFn: () => callOperation(sessionRequestOp, { id, requestId }),
    enabled: !!id && !!requestId,
  });
export const sourceQuery = (params: SessionLink) =>
  queryOptions({
    queryKey: [...key(params.id), 'source', params.requestId, params.path, params.seq, params.start, params.lines],
    queryFn: () => callOperation(readSessionSourceOp, params),
    gcTime: 0,
    retry: false,
  });
export const rulesQuery = (id?: string) =>
  infiniteQueryOptions({
    queryKey: [...key(id ?? ''), 'rules'],
    initialPageParam: null as number | null,
    queryFn: ({ pageParam }) => callOperation(sessionRulesOp, { id, before: pageParam ?? undefined }),
    getNextPageParam: (r) => r.next,
    enabled: id !== '',
  });
export const checksQuery = (id: string, ruleId: string, runId?: string) =>
  infiniteQueryOptions({
    queryKey: [...key(id), 'runs', ruleId, runId],
    initialPageParam: null as number | null,
    queryFn: ({ pageParam }) => callOperation(sessionRuleRunsOp, { id, ruleId, runId, before: pageParam ?? undefined }),
    getNextPageParam: (r) => r.next,
  });
export const automationQuery = (id: string) =>
  queryOptions({
    queryKey: [...key(id), 'automation'],
    queryFn: () => callOperation(assistantAutomationOp, { id }),
    enabled: !!id,
  });

export function refreshContinuity(client: QueryClient, id: string) {
  return Promise.all([refreshServerQueries(client, key(id)), refreshServerQueries(client, key(''))]);
}

// 请求超时时复用原键；换内容、目标、动作或一次提交成功后才换键。
export function useCommandKey() {
  const previous = useRef<{ intent: string; key: string } | null>(null);
  return {
    for(input: unknown) {
      const intent = JSON.stringify(input);
      if (!previous.current || previous.current.intent !== intent)
        previous.current = { intent, key: crypto.randomUUID() };
      return previous.current.key;
    },
    clear() {
      previous.current = null;
    },
  };
}

export function useRuleAction() {
  const client = useQueryClient();
  const token = useCommandKey();
  return useMutation({
    mutationFn: (input: Omit<RuleCommand, 'clientKey'>) =>
      callOperation(changeSessionRuleOp, { ...input, clientKey: token.for(input) }),
    onSuccess: () => token.clear(),
    onSettled: (_, __, { id }) => refreshContinuity(client, id),
  });
}
export function useAutomationAction() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: AutomationChange) => callOperation(changeAssistantAutomationOp, input),
    onSettled: (_, __, { id }) => refreshContinuity(client, id),
  });
}
export function useApproveRule(owner: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: { id: string; ruleSpec: RuleSpec; expectedZone: string }) =>
      callOperation(confirmAssistantCallOp, input),
    onError: () => client.invalidateQueries({ queryKey: ['assistant-rule-clock'] }),
    onSettled: () => refreshContinuity(client, owner),
  });
}
