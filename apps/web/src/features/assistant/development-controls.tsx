import { type AssistantConversationDTO, DevelopmentWorkspaceStatus as Status } from '@aw/shared';
import { type Ref, useImperativeHandle, useState } from 'react';
import { Button } from '../../components/button.tsx';
import { Icon } from '../../components/icon.tsx';
import { IconButton } from '../../components/icon-button.tsx';
import { DEVELOPMENT_COPY as C } from '../../copy/development.ts';
import s from './development.module.css';
import { AgentDialog } from './development-agents.tsx';
import { WorkspaceDialog } from './development-workspaces.tsx';
import { WorkspaceOverview, waitingToWrite } from './workspace-activity.tsx';

import { Branch } from './workspace-context.tsx';
import { inWorkspace } from './workspace-state.ts';

export type DevelopmentHandle = { openAgents(): void; openWorkspace(): void };

export function workspaceLabel(c?: AssistantConversationDTO) {
  if (!c?.workspace) return C.transfer;
  return c.usage.latest || c.continuation ? C.other : C.change;
}
export function DevelopmentControls({
  conversation: c,
  ref,
  projectId,
  placement,
}: {
  conversation: AssistantConversationDTO | undefined;
  projectId?: string | null;
  ref?: Ref<DevelopmentHandle>;
  placement?: 'header' | 'menu' | undefined;
}) {
  const [open, setOpen] = useState<'workspace' | 'agents'>();
  const workspace = c?.workspace;
  const close = () => setOpen(undefined);
  const manage = () => setOpen('workspace');
  const switchAgent = () => setOpen(workspace ? 'agents' : 'workspace');
  useImperativeHandle(ref, () => ({ openAgents: switchAgent, openWorkspace: manage }));
  const choose = workspaceLabel(c);
  const untrusted = workspace && !workspace.trusted && workspace.configSources.length > 0;
  return (
    <>
      {workspace ? (
        <>
          {c && waitingToWrite(c) && <WorkspaceOverview waiting={c} />}
          {placement === 'header' && inWorkspace(c) ? (
            <button type="button" className={s.branch} aria-label={choose} title={workspace.directory} onClick={manage}>
              <Icon name="branch" size="sm" />
              <span className="ellipsis">
                <Branch conversation={c} />
              </span>
            </button>
          ) : (
            <IconButton icon="branch" label={choose} onClick={manage} />
          )}
          {workspace.status !== Status.Ready && (
            <span className="hint">{workspace.status === Status.Released ? C.released : C.missing}</span>
          )}
          {untrusted && (
            <Button size="sm" onClick={manage}>
              {C.trust}
            </Button>
          )}
          {c?.agent && (
            <Button variant="ghost" size="sm" title={C.agents} onClick={switchAgent}>
              <span className={s.agent}>{C.agent(c.agent)}</span>
            </Button>
          )}
        </>
      ) : placement === 'header' ? (
        <IconButton icon="branch" label={C.transfer} onClick={manage} />
      ) : placement === 'menu' ? null : (
        <Button variant="ghost" size="sm" icon="branch" onClick={manage}>
          {C.transfer}
        </Button>
      )}
      {open === 'workspace' && (
        <WorkspaceDialog source={c} initialProjectId={c?.projectId ?? projectId} close={close} />
      )}
      {open === 'agents' && c && workspace && (
        <AgentDialog conversation={c} projectId={workspace.projectId} close={close} />
      )}
    </>
  );
}
