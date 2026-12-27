import {
  type AssistantConversationDTO,
  DevelopmentRole,
  DevelopmentWorkspaceKind as Kind,
  PermissionMode,
  type ProjectDTO,
  DevelopmentWorkspaceStatus as Status,
} from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { COMMON_COPY } from '../../copy/common.ts';
import { DEVELOPMENT_COPY as C, workspaceKindLabel } from '../../copy/development.ts';
import { PERMISSIONS_COPY } from '../../copy/permissions.ts';
import { ACTIVITY_COPY } from '../../copy/workspace-activity.ts';
import { conversationsQuery } from './assistant.queries.ts';
import { titleOf } from './conversation-menu.tsx';
import { AgentDialog } from './development-agents.tsx';
import { WorkspaceDialog } from './development-workspaces.tsx';
import s from './working-environment.module.css';
import { workspaceActivityQuery } from './workspace-activity.tsx';
import { changesQuery, type DevelopmentConversation, inWorkspace, offManagedBranch } from './workspace-state.ts';

function Occupancy({ conversation: c }: { conversation: DevelopmentConversation }) {
  const { projectId, id } = c.workspace;
  const all = useQuery(conversationsQuery);
  const chats = all.data?.filter((chat) => chat.projectId === projectId) ?? [];
  const activity = useQuery({
    ...workspaceActivityQuery(projectId, chats),
    enabled: all.isSuccess,
    refetchOnMount: 'always',
  });
  if (activity.isError) return <ErrorState error={activity.error} onRetry={() => void activity.refetch()} />;
  if (all.isError) return <ErrorState error={all.error} onRetry={() => void all.refetch()} />;
  if (all.isPending || activity.isPending) return COMMON_COPY.loading;
  const location = activity.data.items.find((w) => w.id === id);
  if (!location || location.changes === null) return C.missing;
  // 主目录为每次新建分配不同的工作区 ID。只合计服务端已核实、仍属于本项目的主目录记录。
  const shared =
    location.kind === Kind.Direct
      ? activity.data.items.filter((w) => w.projectId === projectId && w.kind === Kind.Direct && w.changes !== null)
      : [location];
  const ids = new Set(shared.map((w) => w.id));
  const others = chats.filter((other) => other.id !== c.id && other.workspace && ids.has(other.workspace.id));
  const terminals = shared.reduce((count, item) => count + item.terminals, 0);
  const owner = all.data.find((item) => item.id === location.ownerId);
  return (
    <>
      <span>
        {location.ownerId === c.id
          ? C.occupiedHere
          : owner
            ? C.writingElsewhere(titleOf(owner))
            : location.ownerId
              ? ACTIVITY_COPY.writing
              : C.noWriteOwner}
      </span>
      <small>
        {C.conversations(others.length)} · {ACTIVITY_COPY.terminals(terminals)}
      </small>
      {others.length > 0 && (
        <ul>
          {others.map((item) => (
            <li key={item.id}>
              {titleOf(item)}
              {item.busy && C.running}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function WorkspaceEnvironment({
  conversation: c,
  project,
}: {
  conversation: DevelopmentConversation;
  project: string;
}) {
  const [open, show] = useState<'details' | 'agents' | 'workspace'>();
  const trigger = useRef<HTMLButtonElement>(null);
  const close = () => {
    show(undefined);
    // 等弹窗卸载后再还原焦点。用户已经回到输入框时，保留新的键盘目标。
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) trigger.current?.focus();
    });
  };
  const w = c.workspace;
  const live = useQuery(changesQuery(c));
  const kind = workspaceKindLabel(w.kind);
  const ready = w.status === Status.Ready;
  const blocked = !w.trusted && w.configSources.length > 0;
  const branch = ready && live.data && !live.isError ? (live.data.branch ?? C.detached) : undefined;
  const moved = offManagedBranch(w, live.data?.branch);
  const state = !ready
    ? C.unavailable
    : blocked
      ? C.pendingTrust
      : live.isError
        ? C.statusError
        : moved
          ? C.differentBranch
          : c.agent
            ? C.modes[c.agent.role]
            : C.missingRole;
  const mode = c.agent ? C.agentMode(c.agent) : C.missingRole;
  const active = ready && !blocked && !live.isError && !moved && !!c.agent;
  const approval = PERMISSIONS_COPY[c.permissionMode ?? PermissionMode.Ask];
  return (
    <div className={s.scope}>
      <button
        ref={trigger}
        type="button"
        className={s.summary}
        aria-label={C.environment([project, kind, branch].filter(Boolean).join(' · '), active ? mode : state)}
        aria-haspopup="dialog"
        title={w.directory}
        data-blocked={!active || undefined}
        onClick={() => {
          if (ready) void live.refetch({ cancelRefetch: false });
          show('details');
        }}
      >
        <Icon name={active ? 'branch' : 'alert'} size="sm" />
        <span className={s.project}>{project}</span>
        <span>{kind}</span>
        {branch && <code>{branch}</code>}
        <span className={s.state}>{state}</span>
        {c.agent && !c.agent.builtin && <span className={s.agent}>{c.agent.name}</span>}
        <Icon name="chevDown" size="sm" />
      </button>
      {open === 'details' && (
        <Dialog
          open
          title={C.currentWorkspace}
          description={project}
          onOpenChange={close}
          footer={
            <>
              <Button onClick={() => show('workspace')}>{C.adjustScope}</Button>
              <Button onClick={() => show('agents')}>{C.workMode}</Button>
              <Button variant="primary" onClick={close}>
                {COMMON_COPY.close}
              </Button>
            </>
          }
        >
          <dl className={s.details}>
            <dt>{C.selectedWorkspace}</dt>
            <dd>
              <strong>{kind}</strong>
              <code>{w.directory}</code>
            </dd>
            {ready && (
              <>
                <dt>{C.currentBranch}</dt>
                <dd>
                  {live.isError ? (
                    <ErrorState error={live.error} onRetry={() => void live.refetch()} />
                  ) : (
                    <code>
                      {branch ?? COMMON_COPY.loading} {live.data?.commit?.slice(0, 10)}
                    </code>
                  )}
                  {moved && <small>{C.backToBranch(w.branch)}</small>}
                </dd>
              </>
            )}
            {w.baseSha && (
              <>
                <dt>{C.startPoint}</dt>
                <dd>
                  <code>{w.baseSha}</code>
                </dd>
              </>
            )}
            <dt>{C.occupancy}</dt>
            <dd>{ready ? <Occupancy conversation={c} /> : w.status === Status.Released ? C.released : C.missing}</dd>
            <dt>{C.workMode}</dt>
            <dd>
              <strong>{mode}</strong>
              {!active ? <small>{state}</small> : c.agent && <small>{C.about[c.agent.role]}</small>}
              {c.delegationParentId && <small>{C.inheritedMode}</small>}
            </dd>
            <dt>{C.approval}</dt>
            <dd>
              <strong>{approval.name}</strong>
              {active && c.agent && <small>{c.agent.role === DevelopmentRole.Build ? C.oneTurn : C.inspectOnly}</small>}
            </dd>
            <dt>{C.trustState}</dt>
            <dd>
              {w.trusted ? C.trusted : blocked ? C.pendingTrust : C.noConfig}
              {blocked && <small>{C.risk}</small>}
            </dd>
          </dl>
        </Dialog>
      )}
      {open === 'agents' && <AgentDialog conversation={c} projectId={w.projectId} close={close} />}
      {open === 'workspace' && <WorkspaceDialog source={c} initialProjectId={w.projectId} close={close} />}
    </div>
  );
}

/** 普通和仅绑定项目的讨论继续使用项目选择器；不为它们暗示已获仓库权限。 */
export function WorkingEnvironment({
  conversation,
  projects,
}: {
  conversation: AssistantConversationDTO | undefined;
  projects: readonly ProjectDTO[];
}) {
  if (!inWorkspace(conversation)) return null;
  const projectId = conversation.workspace.projectId;
  const project = projects.find((p) => p.id === projectId)?.name ?? projectId;
  return <WorkspaceEnvironment key={conversation.id} conversation={conversation} project={project} />;
}
