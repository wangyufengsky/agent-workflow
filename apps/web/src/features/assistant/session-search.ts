import { searchConversationsOp } from '@aw/shared';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { ApiError, callOperation } from '../../api/client.ts';
import { ROUTES } from '../../app/routes.ts';
import { ASSISTANT_COPY as A } from '../../copy/assistant.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { ERROR_COPY } from '../../copy/errors.ts';
import { SESSION_COPY as S } from '../../copy/sessions.ts';
import { projectsQuery } from '../projects/projects.queries.ts';
import { conversationsQuery } from './assistant.queries.ts';
import { titleOf } from './conversation-menu.tsx';
import { locateMessage } from './reading-position.ts';

export function useVisitSession() {
  const navigate = useNavigate();
  return (id: string, key?: string) => {
    if (key) locateMessage(id, key);
    void navigate({ to: ROUTES.home, search: { conversation: id } });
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
        run: () => visit(c.id, hit.seq === null ? undefined : (hit.partId ?? String(hit.seq))),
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
  return items;
}
