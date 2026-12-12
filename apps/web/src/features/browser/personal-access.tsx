import {
  getAssistantBrowserControlOp,
  listPersonalBrowserOp,
  type PersonalAccess,
  setPersonalAccessOp,
} from '@aw/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouterState } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { queryKeys } from '../../api/query-keys.ts';
import { ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { ASSISTANT_BROWSER_COPY as A } from '../../copy/assistant.ts';
import { EVIDENCE_COPY as C } from '../../copy/browser-evidence.ts';
import { useUiStore } from '../../state/ui.store.ts';
import { conversationsQuery } from '../assistant/assistant.queries.ts';
import { BrowserActivityDrawer } from '../assistant/browser-activity-drawer.tsx';
import { titleOf } from '../assistant/conversation-menu.tsx';
import styles from './evidence.module.css';

export const personalKey = ['personal-browser', 'tabs'] as const;
export function PersonalBrowserGuard() {
  const { data } = useQuery({ queryKey: personalKey, queryFn: () => callOperation(listPersonalBrowserOp, {}) });
  return data?.access ? <GrantBar key={data.access.id} grant={data.access} /> : null;
}

function GrantBar({ grant }: { grant: PersonalAccess }) {
  const { mode, conversationId: id, tabId } = grant;
  const [history, setHistory] = useState(false);
  const qc = useQueryClient();
  const selected = useUiStore((s) => s.activeConversationId);
  const route = useRouterState({ select: (s) => s.location });
  const conversations = useQuery(conversationsQuery);
  const owner = conversations.data?.find((c) => c.id === id);
  const info = useQuery({
    queryKey: [...queryKeys.assistantBrowserControl(id), tabId],
    queryFn: () => callOperation(getAssistantBrowserControlOp, { id, tabId }),
  });
  const { mutate, error, isPending } = useMutation({
    mutationFn: (action: 'take' | 'return' | 'revoke') =>
      callOperation(setPersonalAccessOp, { tabId, change: { action, grantId: grant.id } }),
    onSettled: () => qc.invalidateQueries({ queryKey: personalKey }),
  });
  const drafting = route.pathname === ROUTES.home && route.search.assistant === true && !route.search.conversation;
  useEffect(() => {
    if (selected !== id || drafting || (conversations.isSuccess && (!owner || owner.archived))) mutate('revoke');
  }, [selected, id, drafting, mutate, conversations.isSuccess, owner]);
  useEffect(() => {
    const stop = () => mutate('revoke');
    window.addEventListener('aw:personal-stop', stop);
    return () => window.removeEventListener('aw:personal-stop', stop);
  }, [mutate]);
  return (
    <div className={styles.grant}>
      <strong>{C.modes[mode]}</strong>
      <span className="ellipsis">{C.label(owner ? titleOf(owner) : '', grant.origin)}</span>
      {mode !== 'read' && (
        <Button
          variant="primary"
          size="sm"
          disabled={isPending}
          onClick={() => mutate(mode === 'manual' ? 'return' : 'take')}
        >
          {mode === 'manual' ? C.giveBack : C.take}
        </Button>
      )}
      <Button size="sm" onClick={() => mutate('revoke')}>
        {C.stop}
      </Button>
      <Button size="sm" variant="ghost" onClick={() => setHistory(true)}>
        {A.history}
      </Button>
      <BrowserActivityDrawer open={history} onOpenChange={setHistory} activity={info.data?.activity ?? []} />
      {error && <ErrorState error={error} />}
    </div>
  );
}
