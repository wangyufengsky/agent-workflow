import { type AssistantConversationDTO, DevelopmentWorkspaceStatus as Status } from '@aw/shared';
import { type Ref, useImperativeHandle, useState } from 'react';
import { Button } from '../../components/button.tsx';
import { IconButton } from '../../components/icon-button.tsx';
import { DEVELOPMENT_COPY as C } from '../../copy/development.ts';
import s from './development.module.css';
import { AgentDialog } from './development-agents.tsx';
import { WorkspaceDialog } from './development-workspaces.tsx';
import { WorkspaceOverview, waitingToWrite } from './workspace-activity.tsx';

export function DevelopmentControls({
  conversation: c,
  ref,
  projectId,
}: {
  conversation: AssistantConversationDTO | undefined;
  projectId?: string | null;
  ref?: Ref<{ openAgents(): void }>;
}) {
  const [open, setOpen] = useState<'workspace' | 'agents'>();
  const workspace = c?.workspace;
  const close = () => setOpen(undefined);
  const manage = () => setOpen('workspace');
  const switchAgent = () => setOpen(workspace ? 'agents' : 'workspace');
  useImperativeHandle(ref, () => ({ openAgents: switchAgent }));
  const choose = c?.usage.latest || c?.continuation ? C.other : C.change;
  const untrusted = workspace && !workspace.trusted && workspace.configSources.length > 0;
  return (
    <>
      {workspace ? (
        <>
          {c && waitingToWrite(c) && <WorkspaceOverview waiting={c} />}
          <IconButton icon="branch" label={choose} onClick={manage} />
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
      ) : (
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
