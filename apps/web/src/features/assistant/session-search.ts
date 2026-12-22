import { searchConversationsOp, unifiedSearchOp } from '@aw/shared';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { ApiError, callOperation } from '../../api/client.ts';
import { ROUTES } from '../../app/routes.ts';
import { ASSISTANT_COPY as A, MEMORY_COPY } from '../../copy/assistant.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { ERROR_COPY } from '../../copy/errors.ts';
import { PALETTE_COPY } from '../../copy/palette.ts';
import { SESSION_COPY as S } from '../../copy/sessions.ts';
import { TABS_COPY } from '../../copy/workspace-tabs.ts';
import { projectsQuery } from '../projects/projects.queries.ts';
import { conversationsQuery } from './assistant.queries.ts';
import { collaborationSearchQuery, delegationsQuery } from './collaboration.queries.ts';
import { kindOf, openCollaboration } from './collaboration-status.ts';
import { titleOf } from './conversation-menu.tsx';
import { locateMessage } from './reading-position.ts';
import { openWorkspaceTab } from './workspace-state.ts';

const SEARCH_DELAY_MS = 150;

export function useVisitSession() {
  const navigate = useNavigate();
  const client = useQueryClient();
  return (id: string, key?: string, target?: { parent?: string | undefined; original?: boolean }) => {
    if (target?.parent) {
      const parent = target.parent;
      // 重复检索同一命中不会改变路由，先激活已经加载的委派。
      const job = client.getQueryData(delegationsQuery(parent).queryKey)?.items.find((item) => item.childId === id);
      if (job) openWorkspaceTab(parent, { kind: 'delegation', id: job.id, title: job.goal });
      return void navigate({ to: ROUTES.home, search: { conversation: parent, delegation: id, hit: key } });
    }
    if (key) locateMessage(id, key);
    void navigate({
      to: ROUTES.home,
      search: { conversation: id, original: target?.original || undefined },
    });
  };
}

export function useSessionSearch(query: string) {
  const input = query.trim();
  const [settled, setSettled] = useState('');
  useEffect(() => {
    if (!input) {
      setSettled('');
      return;
    }
    const timer = window.setTimeout(() => setSettled(input), SEARCH_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [input]);

  // 改词后立刻离开旧查询，等待期间只保留本地命令和不可选的加载提示。
  const q = input === settled ? input : '';
  const results = useInfiniteQuery({
    queryKey: ['assistant', 'search', q],
    enabled: q !== '',
    initialPageParam: 0,
    queryFn: ({ pageParam }) => callOperation(searchConversationsOp, { q, offset: pageParam }),
    getNextPageParam: (page) => page.nextOffset,
  });
  const work = useQuery(collaborationSearchQuery(q));
  const unified = useQuery({
    queryKey: ['search', 'unified', q],
    enabled: q !== '',
    queryFn: () => callOperation(unifiedSearchOp, { q, limit: 6 }),
  });
  const conversations = useQuery(conversationsQuery);
  const projects = useQuery(projectsQuery);
  const navigate = useNavigate();
  const visit = useVisitSession();
  if (!input) return [];
  const byId = new Map(conversations.data?.map((c) => [c.id, c]));
  const owners = new Map(projects.data?.map((p) => [p.id, p.name]));
  const items = [];
  for (const page of results.data?.pages ?? []) {
    for (const hit of page.items) {
      const c = byId.get(hit.id);
      if (!c) continue;
      const owner = c.projectId ? (owners.get(c.projectId) ?? A.deletedProject) : S.ordinary;
      items.push({
        id: `session-${hit.id}-${hit.seq}`,
        group: S.title,
        label: hit.seq === null ? titleOf(c) : hit.snippet,
        hint: [hit.seq !== null && titleOf(c), owner, c.delegationParentId && S.child, c.archived && S.archived]
          .filter(Boolean)
          .join(' · '),
        keywords: q,
        run: () =>
          visit(c.id, hit.seq === null ? undefined : (hit.partId ?? String(hit.seq)), { parent: c.delegationParentId }),
      });
    }
  }
  if (results.isPending || results.isError || results.hasNextPage) {
    const error = results.error;
    const label = results.isError
      ? `${error instanceof ApiError ? ERROR_COPY[error.code] : COMMON_COPY.backendUnreachable} ${COMMON_COPY.retry}`
      : results.isPending || results.isFetchingNextPage
        ? COMMON_COPY.loading
        : COMMON_COPY.loadMore;
    items.push({
      id: 'session-more',
      group: S.title,
      label,
      keywords: q,
      keepOpen: true,
      disabled: results.isPending || results.isFetching,
      run: () => void (results.hasNextPage ? results.fetchNextPage() : results.refetch()),
    });
  }

  for (const item of work.data?.items ?? []) {
    const owner = byId.get(item.conversationId);
    if (!owner) continue;
    items.push({
      id: 'session-work-' + item.kind + '-' + item.id,
      group: TABS_COPY.collaboration,
      label: item.title,
      hint: [TABS_COPY[kindOf(item)], titleOf(owner)].join(' · '),
      keywords: q,
      run: () => {
        visit(owner.id, item.seq === null ? undefined : String(item.seq), { original: !!owner.delegationParentId });
        openCollaboration(item);
      },
    });
  }
  if (work.isError)
    items.push({
      id: 'session-work-retry',
      group: TABS_COPY.collaboration,
      label: [
        work.error instanceof ApiError ? ERROR_COPY[work.error.code] : COMMON_COPY.backendUnreachable,
        COMMON_COPY.retry,
      ].join(' '),
      keepOpen: true,
      keywords: q,
      run: () => void work.refetch(),
    });

  for (const hit of unified.data?.memories ?? []) {
    const scope = hit.projectId === null ? MEMORY_COPY.personal : (owners.get(hit.projectId) ?? MEMORY_COPY.project);
    items.push({
      id: `memory-${hit.id}`,
      group: PALETTE_COPY.groupMemories,
      label: hit.snippet,
      hint: scope,
      keywords: q,
      run: () => void navigate({ to: ROUTES.assistantMemory, search: { id: hit.id } }),
    });
  }
  for (const hit of unified.data?.knowledge ?? []) {
    const owner = owners.get(hit.projectId) ?? A.deletedProject;
    items.push({
      id: `knowledge-${hit.conversationId}-${hit.turnId ?? 'title'}`,
      group: PALETTE_COPY.groupKnowledge,
      label: hit.snippet,
      hint: [hit.turnId !== null && hit.title, owner].filter(Boolean).join(' · '),
      keywords: q,
      run: () =>
        void navigate({
          to: ROUTES.knowledgeConversation,
          params: { conversationId: hit.conversationId },
          search: hit.turnId === null ? {} : { turn: hit.turnId },
        }),
    });
  }
  for (const hit of unified.data?.designs ?? []) {
    const owner = hit.projectId === null ? undefined : (owners.get(hit.projectId) ?? A.deletedProject);
    items.push({
      id: `design-${hit.designId}-${hit.sectionId ?? 'title'}`,
      group: PALETTE_COPY.groupDesigns,
      label: hit.sectionTitle ? `${hit.sectionTitle} · ${hit.snippet}` : hit.designTitle,
      hint: [hit.designTitle, owner].filter(Boolean).join(' · '),
      keywords: q,
      run: () =>
        void navigate({
          to: ROUTES.designWorkbench,
          params: { designId: hit.designId },
        }),
    });
  }
  return items;
}
