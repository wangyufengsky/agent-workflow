import { type AssistantConversationDTO, isProductionSshEnvironment, type SshServerDTO, sshActive } from '@aw/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { SSH_COPY as C } from '../../copy/ssh.ts';
import { useUiStore } from '../../state/ui.store.ts';
import { closeTab, draftServers, showServer, updateWorkbench, useWorkbench } from '../assistant/workspace-state.ts';
import s from './command.module.css';
import { ConnectionDialog, useServerLogin } from './connection-dialog.tsx';
import { ServerIdentity } from './identity.tsx';
import { selectionQuery, serversQuery, setSelected } from './servers.queries.ts';

export function useServerChoice(
  c: AssistantConversationDTO | undefined,
  projectId: string | null,
  draftId: string,
  enabled: boolean,
  mention?: string,
) {
  const [dialog, show] = useState<'choose' | 'add'>();
  const [filter, search] = useState('');
  const draft = useWorkbench(draftId).sshDraft;
  const navigate = useNavigate();
  const qc = useQueryClient();
  const selection = useQuery(selectionQuery(c?.id ?? ''));
  const all = useQuery({ ...serversQuery, enabled: enabled && (!!dialog || !!mention || !!draft?.length) });
  const chosen = c
    ? (selection.data?.items ?? [])
    : (all.data?.items.filter((server) => draft?.some((d) => d.id === server.id)) ?? []);
  const pinned = (server: SshServerDTO) => Number(!!projectId && server.projectIds.includes(projectId));
  function matches(needle: string, includeSelected = false) {
    return (all.data?.items ?? [])
      .filter(
        (server) =>
          (includeSelected || !chosen.some((i) => i.id === server.id)) &&
          [C.title, 'ssh', server.name, server.environment, C.account(server)].some((v) =>
            v.toLowerCase().includes(needle.toLowerCase()),
          ),
      )
      .sort((a, b) => pinned(b) - pinned(a));
  }
  function close() {
    show(undefined);
    search('');
  }
  const change = useMutation({
    mutationFn: async ({ item, select }: { item: SshServerDTO; select: boolean }) => {
      if (c) {
        const result = await setSelected(c.id, item, select);
        qc.setQueryData(selectionQuery(c.id).queryKey, result);
        if (!select) closeTab(c.id, `server:${item.id}`);
      } else {
        const pending = draftServers(draftId).filter((s) => s.id !== item.id);
        if (select && item.connectionId) pending.push({ id: item.id, connectionId: item.connectionId });
        updateWorkbench(draftId, { sshDraft: pending });
      }
    },
    onSuccess: (_, { item, select }) => {
      close();
      if (select && c && chosen.some((s) => s.id === item.id)) {
        showServer(c.id, item.id, item.name);
        if (window.location.pathname !== ROUTES.home)
          void navigate({ to: ROUTES.home, search: { conversation: c.id } });
      }
      useUiStore.getState().focusHomeInput();
    },
  });
  const select = (item: SshServerDTO) => change.mutate({ item, select: true });
  const login = useServerLogin(select, close);
  const candidates = matches(filter);
  const menu = enabled ? { label: C.choose, icon: 'server' as const, onSelect: () => show('choose') } : undefined;
  const targets = chosen.length > 0 && (
    <div className={s.targets} data-testid="ssh-targets">
      {chosen.map((item) => {
        const active = selection.data?.activities.find((r) => r.serverId === item.id && sshActive(r.state));
        return (
          <div
            key={item.id}
            className={s.chip}
            data-offline={!item.connectionId || undefined}
            data-prod={isProductionSshEnvironment(item.environment) || undefined}
          >
            <button
              type="button"
              title={C.account(item)}
              onClick={() => {
                if (!c) return show('choose');
                void login.connect(item);
              }}
            >
              <Icon name="server" size="sm" />
              <strong>{[item.environment, item.name].filter(Boolean).join(' · ')}</strong>
              <span>{C.account(item)}</span>
              {!item.connectionId ? <span>{C.offline}</span> : active ? <span>{C.state[active.state]}</span> : null}
            </button>
            <button
              type="button"
              title={C.removeFromChat}
              aria-label={C.removeFromChat}
              disabled={change.isPending}
              onClick={() => change.mutate({ item, select: false })}
            >
              <Icon name="x" size="sm" />
            </button>
          </div>
        );
      })}
    </div>
  );
  return {
    menu,
    suggestions: enabled && mention ? matches(mention.slice(1), !!c).map((server) => ({ server })) : [],
    choose(server: SshServerDTO) {
      void login.connect(server);
    },
    panel: enabled && (
      <>
        {!c && targets}
        {dialog === 'choose' ? (
          <Dialog
            open
            title={C.choose}
            onOpenChange={(open) => !open && close()}
            footer={
              <Button size="sm" icon="plus" onClick={() => show('add')}>
                {C.add}
              </Button>
            }
          >
            <p className="sub">{C.chooseHint}</p>
            {c && targets}
            <input
              className="input"
              value={filter}
              aria-label={C.search}
              placeholder={C.search}
              onChange={(e) => search(e.target.value)}
            />
            <div className={s.choices}>
              {candidates.map((item) => (
                <div className={s.choice} key={item.id}>
                  <ServerIdentity server={item} />
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={login.pending || change.isPending}
                    onClick={() => void login.connect(item)}
                  >
                    {C.select}
                  </Button>
                </div>
              ))}
              {!candidates.length && all.data && (!chosen.length || !!filter) && (
                <p className="sub">{all.data.items.length ? C.noMatches : C.empty}</p>
              )}
            </div>
            {all.error && <ErrorState error={all.error} />}
            {change.error && <ErrorState error={change.error} />}
          </Dialog>
        ) : (
          dialog === 'add' && <ConnectionDialog close={close} done={close} select={select} />
        )}
        {login.dialog}
        {change.error && !dialog && <ErrorState error={change.error} />}
        {selection.error && <ErrorState error={selection.error} />}
      </>
    ),
  };
}
