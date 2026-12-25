import {
  type AssistantConversationDTO,
  DevelopmentWorkspaceKind,
  DevelopmentWorkspaceStatus,
  listWorkspaceActivityOp,
  TASK_DISPLAY_GROUP,
  type TaskTransferDTO,
  type WorkspaceActivity,
} from '@aw/shared';
import { queryOptions, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { IconButton } from '../../components/icon-button.tsx';
import { ASSISTANT_COPY as A } from '../../copy/assistant.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { DEVELOPMENT_COPY as D } from '../../copy/development.ts';
import { WORKBENCH_COPY as W } from '../../copy/workbench.ts';
import { ACTIVITY_COPY as C } from '../../copy/workspace-activity.ts';
import { ModelSlotsLine } from '../attempts/model-slots.tsx';
import { environmentQuery } from '../onboarding/environment.queries.ts';
import { projectsQuery } from '../projects/projects.queries.ts';
import { useSettings } from '../settings/settings.queries.ts';
import { TaskBadge } from '../tasks/task-badge.tsx';
import { conversationsQuery, useAbortAssistant } from './assistant.queries.ts';
import { titleOf } from './conversation-menu.tsx';
import { WorkspaceDialog } from './development-workspaces.tsx';
import { locateMessage, originalSession, waitingFor } from './reading-position.ts';
import { transfersQuery } from './task-transfer.queries.ts';
import s from './workspace-activity.module.css';
import { openPanel } from './workspace-state.ts';

export function workspaceActivityQuery(id: string | null | undefined, chats: readonly AssistantConversationDTO[]) {
  return queryOptions({
    queryKey: [
      'workspace-activity',
      id ?? '',
      chats.filter((c) => c.workspace).map((c) => [c.workspace?.id, c.busy, c.writeOwnerId, c.workspace?.status]),
    ],
    enabled: id !== null,
    queryFn: () => callOperation(listWorkspaceActivityOp, { projectId: id ?? undefined }),
  });
}

export function waitingToWrite(c: AssistantConversationDTO) {
  return !!c.writeOwnerId && c.writeOwnerId !== c.id;
}
function pending(c: AssistantConversationDTO) {
  return c.pendingPermissions.length + c.pendingConfirmationIds.length;
}
function status(c: AssistantConversationDTO) {
  if (pending(c)) return C.pending(pending(c));
  if (waitingToWrite(c)) return C.waiting;
  if (c.queuePosition) return C.modelQueue(c.queuePosition);
  if (c.writeOwnerId) return C.writing;
  return c.busy ? W.running : C.idle;
}
function WorkspaceLine({
  item,
  conversation,
  visit,
  manage,
}: {
  item: WorkspaceActivity;
  conversation?: AssistantConversationDTO;
  visit: () => void;
  manage: () => void;
}) {
  return (
    <>
      <code>
        {item.branch ?? D.detached} · {item.directory}
      </code>
      <div className={s.row}>
        {item.changes === null ? (
          <span className="hint">{D.missing}</span>
        ) : conversation ? (
          <>
            <Link
              to={ROUTES.home}
              search={originalSession(conversation)}
              onClick={() => {
                openPanel(conversation.id, 'changes');
                visit();
              }}
            >
              {C.changes(item.changes)}
            </Link>
            <Link
              to={ROUTES.home}
              search={originalSession(conversation)}
              onClick={() => {
                openPanel(conversation.id, 'terminal');
                visit();
              }}
            >
              {C.terminals(item.terminalOwners.filter((id) => id === conversation.id).length)}
            </Link>
          </>
        ) : (
          <span className="hint">
            {C.changes(item.changes)} · {C.terminals(item.terminals)}
          </span>
        )}
        {item.kind === DevelopmentWorkspaceKind.Isolated && (
          <Button size="sm" onClick={manage}>
            {C.manage}
          </Button>
        )}
      </div>
    </>
  );
}
function ConversationRow({
  c,
  owner,
  workspace,
  tasks,
  project,
  visit,
  manage,
  create,
  defaultModel,
}: {
  c: AssistantConversationDTO;
  owner: AssistantConversationDTO | undefined;
  workspace: WorkspaceActivity | undefined;
  tasks: TaskTransferDTO[];
  defaultModel: string;
  project: string;
  visit: () => void;
  manage: (w: WorkspaceActivity) => void;
  create: () => void;
}) {
  const abort = useAbortAssistant();
  const model = c.modelPreference?.model ?? c.agent?.modelPreference?.model ?? defaultModel;
  const hasOwner = owner && owner.id !== c.id;
  return (
    <section className={s.item} aria-label={titleOf(c)}>
      <div className={s.row}>
        <Link
          to={ROUTES.home}
          search={originalSession(c)}
          onClick={() => {
            const key = waitingFor(c);
            if (key) locateMessage(c.id, key);
            visit();
          }}
        >
          {titleOf(c)}
        </Link>
        <span>{status(c)}</span>
        {c.busy && (
          <Button size="sm" pending={abort.isPending} onClick={() => abort.mutate(c.id)}>
            {waitingToWrite(c) || c.queuePosition ? C.cancel : C.stop}
          </Button>
        )}
      </div>
      {abort.isError && <ErrorState error={abort.error} />}
      <span className="hint">
        {[
          project,
          c.agent ? D.agent(c.agent) : C.general,
          (c.busy && !waitingToWrite(c) && !c.queuePosition ? c.usage.latest?.model : null) ?? model,
          c.archived && W.archived,
        ]
          .filter(Boolean)
          .join(' · ')}
      </span>
      {workspace ? (
        <WorkspaceLine item={workspace} conversation={c} visit={visit} manage={() => manage(workspace)} />
      ) : (
        c.workspace && (
          <code>
            {D.original(c.workspace.branch ?? c.workspace.baseSha)} · {c.workspace.directory}
            {c.workspace.status === DevelopmentWorkspaceStatus.Released && D.released}
          </code>
        )
      )}
      {hasOwner && (
        <div className={s.row}>
          <Link to={ROUTES.home} search={originalSession(owner)} onClick={visit}>
            {C.owner(titleOf(owner))}
          </Link>
          {waitingToWrite(c) && (
            <Button size="sm" onClick={create}>
              {C.newWorkspace}
            </Button>
          )}
        </div>
      )}
      {tasks.map((t) => (
        <div key={t.taskId} className={s.row}>
          <Link to={ROUTES.task} params={{ taskId: t.taskId }} onClick={visit}>
            {t.title}
          </Link>
          <TaskBadge group={TASK_DISPLAY_GROUP[t.status]} />
        </div>
      ))}
    </section>
  );
}
type Scope = { id: string | null; label: string };
function ActivityDialog({
  scope,
  close,
  visit,
  first,
}: {
  scope: Scope | undefined;
  close: () => void;
  visit: () => void;
  first: string | undefined;
}) {
  const projects = useQuery(projectsQuery);
  const settings = useSettings();
  const environment = useQuery(environmentQuery);
  const defaultModel = settings['ai.defaultModel'] ?? environment.data?.models.defaultModel ?? D.defaultModel;
  const conversations = useQuery(conversationsQuery);
  const transfers = useQuery(transfersQuery);
  const all = conversations.data ?? [];
  const chats = all.filter((c) => !scope || c.projectId === scope.id);
  const id = scope?.id;
  const activity = useQuery(workspaceActivityQuery(id, chats));
  const [manage, setManage] = useState<WorkspaceActivity>();
  const [create, setCreate] = useState<AssistantConversationDTO>();
  const items = activity.data?.items ?? [];
  const workspaces = new Map(items.map((w) => [w.id, w]));
  const associated = new Set(chats.map((c) => c.workspace?.id));
  const orphaned = items.filter((w) => !associated.has(w.id));
  const names = new Map(projects.data?.map((p) => [p.id, p.name]));
  const byId = new Map(all.map((c) => [c.id, c]));
  const tasks = Map.groupBy(transfers.data ?? [], (t) => t.conversationId);
  const priority = (c: AssistantConversationDTO) =>
    c.id === first ? 4 : pending(c) ? 3 : c.busy ? 2 : c.archived ? 0 : 1;
  if (manage)
    return <WorkspaceDialog initialProjectId={manage.projectId} initialWorkspaceId={manage.id} close={visit} />;
  if (create) return <WorkspaceDialog initialProjectId={create.projectId} source={create} close={visit} />;
  return (
    <Dialog
      open
      onOpenChange={close}
      title={scope ? C.project(scope.label) : C.title}
      description={C.note}
      footer={
        <>
          <Button
            pending={activity.isFetching}
            onClick={() => {
              if (id !== null) void activity.refetch();
              void conversations.refetch();
              void transfers.refetch();
            }}
          >
            {D.refresh}
          </Button>
          <Button onClick={close}>{COMMON_COPY.close}</Button>
        </>
      }
    >
      <ModelSlotsLine />
      {conversations.isError && <ErrorState error={conversations.error} />}
      {transfers.isError && <ErrorState error={transfers.error} />}
      {projects.isError && <ErrorState error={projects.error} />}
      {activity.isError && <ErrorState error={activity.error} />}
      {conversations.isPending || activity.isLoading ? (
        <p className="hint">{COMMON_COPY.loading}</p>
      ) : (
        !chats.length && !orphaned.length && <p className="hint">{C.empty}</p>
      )}
      {chats
        .toSorted((a, b) => priority(b) - priority(a))
        .map((c) => {
          const workspace = c.workspace ? workspaces.get(c.workspace.id) : undefined;
          const ownerId = c.writeOwnerId ?? workspace?.ownerId;
          return (
            <ConversationRow
              defaultModel={defaultModel}
              key={c.id}
              c={c}
              owner={ownerId ? byId.get(ownerId) : undefined}
              workspace={workspace}
              tasks={tasks.get(c.id) ?? []}
              project={c.projectId ? (names.get(c.projectId) ?? A.deletedProject) : ''}
              visit={visit}
              manage={setManage}
              create={() => setCreate(c)}
            />
          );
        })}
      {orphaned.map((w) => (
        <section className={s.item} key={w.id}>
          <span>
            {names.get(w.projectId)} · {C.detached}
          </span>
          <WorkspaceLine item={w} visit={visit} manage={() => setManage(w)} />
        </section>
      ))}
    </Dialog>
  );
}
export function WorkspaceOverview({
  project,
  onVisit,
  waiting,
  menu,
}: {
  project?: Scope;
  menu?: React.RefObject<HTMLDivElement | null>;
  onVisit?: () => void;
  waiting?: AssistantConversationDTO;
}) {
  const [open, setOpen] = useState(false);
  const data = useQuery(conversationsQuery).data ?? [];
  const show = () => setOpen(true);
  const close = () => setOpen(false);
  return (
    <>
      {project ? (
        menu ? (
          <button
            type="button"
            onClick={() => {
              menu.current?.hidePopover();
              show();
            }}
          >
            {C.project(project.label)}
          </button>
        ) : (
          <IconButton icon="list" label={C.project(project.label)} onClick={show} />
        )
      ) : (
        <Button size="sm" icon="list" onClick={show}>
          {waiting ? C.waiting : C.summary(data.filter((c) => c.busy).length, data.filter((c) => pending(c)).length)}
        </Button>
      )}
      {open && (
        <ActivityDialog
          scope={project}
          first={waiting?.id}
          close={close}
          visit={() => {
            close();
            onVisit?.();
          }}
        />
      )}
    </>
  );
}
