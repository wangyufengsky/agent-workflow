import {
  type AssistantConversationDTO,
  DevelopmentRole,
  type DevelopmentWorkspaceInfo,
  DevelopmentWorkspaceKind as Kind,
  openDevelopmentConversationOp,
  releaseDevelopmentWorkspaceOp,
  DevelopmentWorkspaceStatus as Status,
  trustDevelopmentProjectOp,
} from '@aw/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useId, useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { queryKeys } from '../../api/query-keys.ts';
import { ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { ASSISTANT_COPY } from '../../copy/assistant.ts';
import { DEV_COPY } from '../../copy/assistant-workbench.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { DEVELOPMENT_COPY as C } from '../../copy/development.ts';
import { ACTIVITY_COPY } from '../../copy/workspace-activity.ts';
import { useUiStore } from '../../state/ui.store.ts';
import { environmentQuery } from '../onboarding/environment.queries.ts';
import { developmentWorkspacesQuery, projectsQuery } from '../projects/projects.queries.ts';
import { conversationsQuery, updateConversation } from './assistant.queries.ts';
import s from './development.module.css';
import { useDevelopmentOptions } from './development-options.tsx';
import { originalSession } from './reading-position.ts';
import { WorkspacePanelLink } from './workspace-panel-link.tsx';
import { updateWorkbench } from './workspace-state.ts';

function Changes({ files }: { files: string[] }) {
  return files.length ? (
    <details>
      <summary>{C.dirty(files.length)}</summary>
      <pre className={s.files}>{files.join('\n')}</pre>
    </details>
  ) : (
    <span className="hint">{C.clean}</span>
  );
}
function Existing({
  item,
  conversations,
  selected,
  name,
  choose,
  close,
  refresh,
}: {
  item: DevelopmentWorkspaceInfo;
  conversations: ReadonlyMap<string, AssistantConversationDTO>;
  selected: boolean;
  name: string;
  choose: (id: string) => void;
  close: () => void;
  refresh: () => Promise<void>;
}) {
  const [confirm, ask] = useState(false);
  const client = useQueryClient();
  const release = useMutation({
    mutationFn: () =>
      callOperation(releaseDevelopmentWorkspaceOp, { id: item.id, outputsRevision: item.outputsRevision }),
    onSuccess: refresh,
    onError: () => client.invalidateQueries({ queryKey: queryKeys.developmentWorkspaces(item.projectId) }),
  });
  const occupied = item.terminals > 0 || item.conversations.some((c) => c.busy);
  const reason = item.locked
    ? C.releaseLocked
    : !item.branch
      ? C.releaseDetached
      : occupied
        ? C.releaseBusy
        : item.changes.length
          ? C.releaseChanges
          : item.ignored.length
            ? C.ignored
            : undefined;
  const bridge = window.aw;
  const ready = item.status === Status.Ready;
  return (
    <section className={s.block} data-selected={selected || undefined}>
      <label className={s.row}>
        <input type="radio" name={name} checked={selected} disabled={!ready} onChange={() => choose(item.id)} />
        {item.branch ?? C.detached} · {C.base(item.baseSha)}
      </label>
      <code>{item.directory}</code>
      <span className="hint">{C.owners(item.conversations.length, item.terminals, item.commits)}</span>
      {item.conversations.map((c) => {
        const owner = conversations.get(c.id);
        const title = c.title || ASSISTANT_COPY.untitled;
        if (owner?.workspace?.id !== item.id) return <span key={c.id}>{title}</span>;
        const count = item.terminalOwners.filter((id) => id === c.id).length;
        return (
          <nav className={s.row} key={c.id} aria-label={title}>
            <Link to={ROUTES.home} search={originalSession(owner)} onClick={close}>
              {title}
              {c.busy && C.running}
            </Link>
            {ready && item.changes.length > 0 && (
              <WorkspacePanelLink conversation={owner} panel="changes" visit={close}>
                {DEV_COPY.showDiff}
              </WorkspacePanelLink>
            )}
            {count > 0 && (
              <WorkspacePanelLink conversation={owner} panel="terminal" visit={close}>
                {ACTIVITY_COPY.terminals(count)}
              </WorkspacePanelLink>
            )}
          </nav>
        );
      })}
      {ready ? (
        <>
          <Changes files={item.changes} />
          {item.ignored.length > 0 && (
            <details open>
              <summary>{C.localFiles}</summary>
              <pre className={s.files}>{item.ignored.join('\n')}</pre>
            </details>
          )}
          {bridge && (
            <div>
              <Button size="sm" onClick={() => void bridge.revealInFinder(item.directory)}>
                {ASSISTANT_COPY.reveal}
              </Button>
            </div>
          )}
          {confirm ? (
            <>
              <span>{C.releaseTip}</span>
              {item.outputs.length > 0 && (
                <>
                  <strong>{C.outputs}</strong>
                  <pre className={s.files}>{item.outputs.join('\n')}</pre>
                </>
              )}
              {reason && <span role="status">{reason}</span>}
              <div className={s.row}>
                <Button size="sm" onClick={() => ask(false)}>
                  {C.keep}
                </Button>
                <Button
                  variant="danger"
                  size="sm"
                  pending={release.isPending}
                  disabled={!!reason}
                  onClick={() => release.mutate()}
                >
                  {C.confirmRelease}
                </Button>
              </div>
              {release.isError && <ErrorState error={release.error} />}
            </>
          ) : (
            <div>
              <Button size="sm" onClick={() => ask(true)}>
                {C.release}
              </Button>
            </div>
          )}
        </>
      ) : (
        <span role="status">
          {item.status === Status.Creating
            ? C.creating
            : item.problem === 'creation' || item.problem === 'interrupted'
              ? C.interrupted
              : C.missing}
        </span>
      )}
    </section>
  );
}

export function WorkspaceDialog({
  source,
  agentId,
  initialProjectId,
  initialWorkspaceId,
  onOpened,
  close,
}: {
  source?: AssistantConversationDTO | undefined;
  agentId?: string | undefined;
  initialWorkspaceId?: string;
  onOpened?: (id: string) => void;
  initialProjectId?: string | null | undefined;
  close: () => void;
}) {
  const projects = useQuery(projectsQuery);
  const client = useQueryClient();
  const navigate = useNavigate();
  const name = useId();
  const [project, setProject] = useState(initialProjectId);
  const [choice, choose] = useState<string>(initialWorkspaceId ?? Kind.Isolated);
  const [ref, setRef] = useState('');
  const [carry, setCarry] = useState(false);
  const projectId = (project ? projects.data?.find((p) => p.id === project) : projects.data?.[0])?.id ?? '';
  const sourceId = source?.id;
  const changeDraft =
    !!source?.workspace &&
    source.projectId === projectId &&
    !source.usage.latest &&
    !source.continuation &&
    !source.busy;
  const options = useDevelopmentOptions(projectId, source, changeDraft, agentId);
  const list = useQuery(developmentWorkspacesQuery(projectId, sourceId));
  const data = list.data;
  const conversations = useQuery(conversationsQuery);
  const owners = new Map(conversations.data?.map((c) => [c.id, c]));
  const existing = data?.items.find((item) => item.id === choice);
  const refresh = async () => {
    await Promise.all([
      client.invalidateQueries({ queryKey: queryKeys.developmentWorkspaces(projectId) }),
      client.invalidateQueries({ queryKey: conversationsQuery.queryKey }),
      client.invalidateQueries({ queryKey: ['workspace-activity'] }),
    ]);
  };
  const trust = useMutation({
    mutationFn: (trusted: boolean) => callOperation(trustDevelopmentProjectOp, { projectId, trusted }),
    onSuccess: () => Promise.all([refresh(), client.invalidateQueries({ queryKey: environmentQuery.queryKey })]),
  });
  const direct = choice === Kind.Direct;
  const start = useMutation({
    mutationFn: () =>
      callOperation(openDevelopmentConversationOp, {
        projectId,
        kind: direct ? Kind.Direct : Kind.Isolated,
        ...(existing && { workspaceId: existing.id }),
        ...(choice === Kind.Isolated && ref.trim() && { ref: ref.trim() }),
        sourceId,
        ...options.input,
        changeDraft,
        carryContext: carry && !!data?.contextPreview,
      }),
    onSuccess: async (c) => {
      if (c.id === sourceId) updateWorkbench(c.id, { refs: [], tree: [], query: '', diagnosticPaths: undefined });
      await updateConversation(client, c);
      onOpened?.(c.id);
      close();
      await navigate({ to: ROUTES.home, search: { conversation: c.id } });
      useUiStore.getState().focusHomeInput();
    },
    onError: () => list.refetch(),
  });
  const configs = [
    ...new Set([...(data?.configSources ?? []), ...(data?.items.flatMap((item) => item.configSources) ?? [])]),
  ];
  return (
    <Dialog
      open
      wide={!!projects.data?.length}
      title={changeDraft ? C.change : C.start}
      onOpenChange={close}
      footer={
        <>
          <Button disabled={start.isPending} onClick={close}>
            {COMMON_COPY.cancel}
          </Button>
          <Button
            variant="primary"
            pending={start.isPending}
            disabled={
              !data ||
              options.blocked ||
              trust.isPending ||
              (!direct && (choice === Kind.Isolated ? !data.commit : existing?.status !== Status.Ready))
            }
            onClick={() => start.mutate()}
          >
            {changeDraft ? C.change : C.start}
          </Button>
        </>
      }
    >
      <div className={s.options}>
        <div className={s.content}>
          {conversations.isError && (
            <ErrorState error={conversations.error} onRetry={() => void conversations.refetch()} />
          )}
          {projects.isError && <ErrorState error={projects.error} onRetry={() => void projects.refetch()} />}
          {projects.data?.length === 0 && (
            <Link to={ROUTES.projects} onClick={close}>
              {C.projects}
            </Link>
          )}
          {projects.isPending && COMMON_COPY.loading}
          {!!projects.data?.length && (
            <>
              <label className="field">
                {C.project}
                <select
                  className="select"
                  value={projectId}
                  onChange={(e) => {
                    setProject(e.target.value);
                    options.reset();
                    setCarry(false);
                    choose(Kind.Isolated);
                    setRef('');
                    start.reset();
                    trust.reset();
                  }}
                >
                  {!projectId && (
                    <option value="" disabled>
                      {C.unavailableProject}
                    </option>
                  )}
                  {projects.data?.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </label>
              {projectId && list.isPending && COMMON_COPY.loading}
              {list.isError && <ErrorState error={list.error} onRetry={() => void list.refetch()} />}
            </>
          )}
          {data && (
            <>
              <section className={s.block}>
                <code>{data.directory}</code>
                <div className={s.row}>
                  <strong>
                    {data.branch ?? C.detached} · {data.commit?.slice(0, 10) ?? C.empty}
                  </strong>
                  <Button size="sm" variant="ghost" pending={list.isFetching} onClick={() => void list.refetch()}>
                    {C.refresh}
                  </Button>
                </div>
                <Changes files={data.changes} />
              </section>
              {(!!configs.length || data.trusted) && (
                <section className={s.block}>
                  <strong>{data.trusted ? C.trusted : C.trust}</strong>
                  <pre className={s.files}>{configs.join('\n')}</pre>
                  <span>{data.trusted ? C.revokeTip : C.risk}</span>
                  <div>
                    <Button size="sm" pending={trust.isPending} onClick={() => trust.mutate(!data.trusted)}>
                      {data.trusted ? C.revoke : C.trust}
                    </Button>
                  </div>
                  {trust.isError && <ErrorState error={trust.error} />}
                </section>
              )}
              {options.fields}
              {source && <span className="hint">{changeDraft ? C.changeNote : C.previous}</span>}
            </>
          )}
        </div>
        {data && (
          <fieldset className={s.content}>
            <legend>{C.choose}</legend>
            <section className={s.block} data-selected={choice === Kind.Isolated || undefined}>
              <label className={s.row}>
                <input
                  type="radio"
                  name={name}
                  checked={choice === Kind.Isolated}
                  disabled={!data.commit}
                  onChange={() => choose(Kind.Isolated)}
                />
                <strong>{C.isolated}</strong>
              </label>
              <span>{data.changes.length ? C.checkout(data.changes.length) : C.isolatedTip}</span>
              {choice === Kind.Isolated && data.commit && (
                <label className="field">
                  {C.reference}
                  <input className="input" placeholder={C.head} value={ref} onChange={(e) => setRef(e.target.value)} />
                </label>
              )}
            </section>
            <section className={s.block} data-selected={direct || undefined}>
              <label className={s.row}>
                <input type="radio" name={name} checked={direct} onChange={() => choose(Kind.Direct)} />
                <strong>{C.direct}</strong>
              </label>
              <span>{options.role === DevelopmentRole.Build ? C.directTip : C.readTip}</span>
            </section>
            {!!data.items.length && <strong>{C.worktrees}</strong>}
            {data.items
              .toSorted((a, b) => Number(b.id === initialWorkspaceId) - Number(a.id === initialWorkspaceId))
              .map((item) => (
                <Existing
                  conversations={owners}
                  key={item.id}
                  name={name}
                  item={item}
                  selected={choice === item.id}
                  choose={choose}
                  close={close}
                  refresh={async () => {
                    if (item.id === choice) choose(Kind.Isolated);
                    await refresh();
                  }}
                />
              ))}
            {data.contextPreview && (
              <section className={s.block}>
                <label className={s.row}>
                  <input type="checkbox" checked={carry} onChange={(e) => setCarry(e.target.checked)} />
                  {C.carry}
                </label>
                <pre className={s.files}>{data.contextPreview}</pre>
              </section>
            )}
          </fieldset>
        )}
      </div>
      {start.isError && <ErrorState error={start.error} />}
    </Dialog>
  );
}
