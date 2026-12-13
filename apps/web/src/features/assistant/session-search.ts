import { searchConversationsOp } from '@aw/shared';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { ApiError, callOperation } from '../../api/client.ts';
import { ROUTES } from '../../app/routes.ts';
import { ASSISTANT_COPY as A } from '../../copy/assistant.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { ERROR_COPY } from '../../copy/errors.ts';
import { SESSION_COPY as S } from '../../copy/sessions.ts';
import { TABS_COPY } from '../../copy/workspace-tabs.ts';
import { projectsQuery } from '../projects/projects.queries.ts';
import { conversationsQuery } from './assistant.queries.ts';
import { collaborationSearchQuery, delegationsQuery } from './collaboration.queries.ts';
import { kindOf, openCollaboration } from './collaboration-status.ts';
import { titleOf } from './conversation-menu.tsx';
import { locateMessage } from './reading-position.ts';
import { openWorkspaceTab } from './workspace-state.ts';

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
  const q = query.trim();
  const results = useInfiniteQuery({
    queryKey: ['assistant', 'search', q],
    enabled: q !== '',
    initialPageParam: 0,
    queryFn: ({ pageParam }) => callOperation(searchConversationsOp, { q, offset: pageParam }),
    getNextPageParam: (page) => page.nextOffset,
  });
  const work = useQuery(collaborationSearchQuery(q));
  const conversations = useQuery(conversationsQuery);
  const projects = useQuery(projectsQuery);
  const visit = useVisitSession();
  if (!q) return [];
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
      disabled: results.isFetching,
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
  return items;
}
