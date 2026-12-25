import { type AssistantSource, assistantSourceKey, openAssistantSourceOp } from '@aw/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useRouterState } from '@tanstack/react-router';
import { callOperation } from '../../api/client.ts';
import { ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { SOURCE_COPY as C } from '../../copy/source-handoff.ts';
import { useUiStore } from '../../state/ui.store.ts';
import { conversationsQuery, updateConversation } from './assistant.queries.ts';
import { useSourceAnchor } from './source-location.ts';

export function SourceEntry({
  source,
  locate,
  anchor,
  onOpened,
}: {
  onOpened?: (() => void) | undefined;
  source: AssistantSource;
  locate?: () => AssistantSource;
  anchor?: string;
}) {
  const navigate = useNavigate();
  const onHome = useRouterState({ select: (s) => s.location.pathname === ROUTES.home });
  const target = useSourceAnchor(anchor ?? '');
  const qc = useQueryClient();
  const linked = useQuery({
    ...conversationsQuery,
    select: (list) =>
      list.some((c) => c.sources?.some((s) => assistantSourceKey(s.source) === assistantSourceKey(source))),
  }).data;
  const open = useMutation({
    mutationFn: () => callOperation(openAssistantSourceOp, { source: locate?.() ?? source }),
    onSuccess: async (c) => {
      await updateConversation(qc, c);
      onOpened?.();
      useUiStore.setState({ activeConversationId: c.id, assistantOpen: !onHome, assistantRecipient: null });
      if (onHome) await navigate({ to: ROUTES.home, search: { conversation: c.id } });
    },
  });
  return (
    <span id={anchor} ref={anchor ? target : undefined} tabIndex={anchor ? -1 : undefined}>
      <Button size="sm" icon="sparkle" pending={open.isPending} onClick={() => open.mutate()}>
        {linked ? C.resume : C.open}
      </Button>
      {open.isError && <ErrorState error={open.error} />}
    </span>
  );
}
