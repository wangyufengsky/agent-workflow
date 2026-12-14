import {
  type AssistantConversationDTO,
  type DevelopmentDelivery,
  DevelopmentRole,
  type DevelopmentWorkspaceInfo,
  DevelopmentWorkspaceKind as Kind,
  listDevelopmentWorkspacesOp,
  openDevelopmentConversationOp,
  PermissionMode,
  releaseDevelopmentWorkspaceOp,
  DevelopmentWorkspaceStatus as Status,
  trustDevelopmentProjectOp,
} from '@aw/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useId, useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { ASSISTANT_COPY } from '../../copy/assistant.ts';
import { DEV_COPY } from '../../copy/assistant-workbench.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { DEVELOPMENT_COPY as C, DIRECT_COPY as D } from '../../copy/development.ts';
import { ACTIVITY_COPY } from '../../copy/workspace-activity.ts';
import { useUiStore } from '../../state/ui.store.ts';
import { environmentQuery } from '../onboarding/environment.queries.ts';
import { PermissionPicker } from '../permissions/permission-picker.tsx';
import { projectsQuery } from '../projects/projects.queries.ts';
import { conversationsQuery, updateConversation } from './assistant.queries.ts';
import s from './development.module.css';
import { useDelivery } from './development-delivery.tsx';
import { openPanel, updateWorkbench } from './workspace-state.ts';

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
  selected,
  name,
  choose,
  close,
  refresh,
}: {
  item: DevelopmentWorkspaceInfo;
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
    onError: () => client.invalidateQueries({ queryKey: ['development', 'workspaces', item.projectId] }),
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
  const owner = item.conversations[0];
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
        const count = item.terminalOwners.filter((id) => id === c.id).length;
        return (
          <div className={s.row} key={c.id}>
            <Link to={ROUTES.home} search={{ conversation: c.id }} onClick={close}>
              {c.title || ASSISTANT_COPY.untitled}
              {c.busy && C.running}
            </Link>
            {count > 0 && (
              <Link
                to={ROUTES.home}
                search={{ conversation: c.id }}
                onClick={() => {
                  openPanel(c.id, 'terminal');
                  close();
                }}
              >
                {ACTIVITY_COPY.terminals(count)}
              </Link>
            )}
          </div>
        );
      })}
      {ready ? (
        <>
          <Changes files={item.changes} />
          {item.changes.length > 0 && owner && (
            <Link
              to={ROUTES.home}
              search={{ conversation: owner.id }}
              onClick={() => {
                updateWorkbench(owner.id, { turn: false });
                openPanel(owner.id, 'changes');
                close();
              }}
            >
              {DEV_COPY.showDiff}
            </Link>
          )}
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

function preferredKind(projectId?: string | null) {
  return projectId && localStorage.getItem('aw.development.kind.' + projectId) === Kind.Direct
    ? Kind.Direct
    : Kind.Isolated;
}

export function WorkspaceDialog({
  launch,
  source,
  agentId,
  initialProjectId,
  initialWorkspaceId,
  onOpened,
  close,
}: {
  launch?: {
    text: string;
    modelPreference: AssistantConversationDTO['modelPreference'];
    permissionMode: PermissionMode;
    send: (conversation: AssistantConversationDTO, delivery?: DevelopmentDelivery) => void;
  };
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
  const build = !!launch && agentId === DevelopmentRole.Build;
  const [choice, choose] = useState<string>(
    initialWorkspaceId ?? (build ? preferredKind(initialProjectId) : launch ? Kind.Direct : Kind.Isolated),
  );
  const [branch, setBranch] = useState('');
  const [permission, setPermission] = useState(launch?.permissionMode ?? PermissionMode.Ask);
  const [ref, setRef] = useState('');
  const [carry, setCarry] = useState(!!launch);
  const projectId =
    projects.data?.find((p) => p.id === project)?.id ??
    (launch && initialProjectId ? '' : (projects.data?.[0]?.id ?? ''));
  const sourceId = source?.id;
  const changeDraft =
    !launch &&
    !!source?.workspace &&
    source.projectId === projectId &&
    !source.usage.latest &&
    !source.continuation &&
    !source.busy;
  const queryKey = ['development', 'workspaces', projectId, sourceId ?? null];
  const list = useQuery({
    queryKey,
    queryFn: () => callOperation(listDevelopmentWorkspacesOp, { projectId, sourceId }),
    enabled: !!projectId,
  });
  const data = list.data;
  const existing = data?.items.find((item) => item.id === choice);
  const refresh = async () => {
    await Promise.all([
      client.invalidateQueries({ queryKey: ['development', 'workspaces', projectId] }),
      client.invalidateQueries({ queryKey: conversationsQuery.queryKey }),
      client.invalidateQueries({ queryKey: ['workspace-activity'] }),
    ]);
  };
  const trust = useMutation({
    mutationFn: (trusted: boolean) => callOperation(trustDevelopmentProjectOp, { projectId, trusted }),
    onSuccess: () => Promise.all([refresh(), client.invalidateQueries({ queryKey: environmentQuery.queryKey })]),
  });
  const direct = choice === Kind.Direct || (build && choice === Kind.Isolated && data?.commit === null);
  const newBranch = build && !existing ? branch.trim() : '';
  const delivery = useDelivery(
    existing ? existing.branch : newBranch || (direct ? (data?.branch ?? null) : null),
    data?.branch ?? null,
  );
  const action = build
    ? D.start
    : launch
      ? agentId === DevelopmentRole.Plan
        ? D.plan
        : D.readonly
      : changeDraft
        ? C.change
        : C.start;
  const start = useMutation({
    mutationFn: () =>
      callOperation(openDevelopmentConversationOp, {
        projectId,
        kind: direct ? Kind.Direct : Kind.Isolated,
        ...(existing && { workspaceId: existing.id }),
        ...(!direct && choice === Kind.Isolated && ref.trim() && { ref: ref.trim() }),
        ...(newBranch && { branch: newBranch }),
        ...(launch && { permissionMode: permission, modelPreference: launch.modelPreference }),
        sourceId,
        agentId,
        changeDraft,
        carryContext: carry && !!data?.contextPreview,
      }),
    onSuccess: async (c) => {
      if (c.id === sourceId) updateWorkbench(c.id, { refs: [], tree: [], query: '', diagnosticPaths: undefined });
      await updateConversation(client, c);
      if (launch) {
        if (build && !existing)
          localStorage.setItem('aw.development.kind.' + projectId, direct ? Kind.Direct : Kind.Isolated);
        launch.send(c, build ? delivery.value : undefined);
        close();
        return;
      }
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
      title={build ? D.confirm : action}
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
              trust.isPending ||
              (build && !delivery.value) ||
              (!!launch && !data.trusted && !!(existing?.configSources ?? data.configSources).length) ||
              (!direct && (choice === Kind.Isolated ? !data.commit : existing?.status !== Status.Ready))
            }
            onClick={() => start.mutate()}
          >
            {action}
          </Button>
        </>
      }
    >
      <div className={launch ? s.launch : s.content}>
        {launch && <pre className={s.files}>{launch.text}</pre>}
        {projects.isError && <ErrorState error={projects.error} onRetry={() => void projects.refetch()} />}
        {(projects.data?.length === 0 || (projects.data && !projectId)) && (
          <Link to={ROUTES.projects} onClick={close}>
            {C.projects}
          </Link>
        )}
        {projects.isPending && COMMON_COPY.loading}
        {projectId && (
          <>
            {launch && initialProjectId ? (
              <strong>{projects.data?.find((p) => p.id === projectId)?.name}</strong>
            ) : (
              <label className="field">
                {C.project}
                <select
                  className="select"
                  value={projectId}
                  onChange={(e) => {
                    setProject(e.target.value);
                    choose(build ? preferredKind(e.target.value) : launch ? Kind.Direct : Kind.Isolated);
                    setBranch('');
                    setPermission(PermissionMode.Ask);
                    setRef('');
                    start.reset();
                    trust.reset();
                  }}
                >
                  {projects.data?.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {list.isPending && COMMON_COPY.loading}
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
            <div className={launch ? s.columns : s.content}>
              <section className={s.block} data-selected={(!direct && choice === Kind.Isolated) || undefined}>
                <label className={s.row}>
                  <input
                    type="radio"
                    name={name}
                    checked={!direct && choice === Kind.Isolated}
                    disabled={!data.commit}
                    onChange={() => choose(Kind.Isolated)}
                  />
                  <strong>{C.isolated}</strong>
                </label>
                <span>{C.isolatedTip}</span>
              </section>
              <section className={s.block} data-selected={direct || undefined}>
                <label className={s.row}>
                  <input type="radio" name={name} checked={direct} onChange={() => choose(Kind.Direct)} />
                  <strong>{C.direct}</strong>
                </label>
                <span>{launch && !build ? C.readTip : C.directTip}</span>
              </section>
            </div>
            {((choice === Kind.Isolated && data.commit) || (build && !existing)) && (
              <div className={s.columns}>
                {choice === Kind.Isolated && data.commit && (
                  <label className="field">
                    {C.reference}
                    <input
                      className="input"
                      placeholder={C.head}
                      value={ref}
                      onChange={(e) => setRef(e.target.value)}
                    />
                  </label>
                )}
                {build && !existing && (
                  <label className="field">
                    {D.branch}
                    <input
                      className="input"
                      value={branch}
                      placeholder={direct ? D.keep : D.generate}
                      onChange={(e) => setBranch(e.target.value)}
                    />
                  </label>
                )}
              </div>
            )}
            {build && (
              <section className={s.block}>
                <div className={s.columns}>{delivery.fields}</div>
                <PermissionPicker value={permission} onChange={setPermission} />
              </section>
            )}
            {!!data.items.length && <strong>{C.worktrees}</strong>}
            {data.items
              .toSorted((a, b) => Number(b.id === initialWorkspaceId) - Number(a.id === initialWorkspaceId))
              .map((item) => (
                <Existing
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
            {source && <span className="hint">{launch ? D.continue : changeDraft ? C.changeNote : C.previous}</span>}
            {data.contextPreview && (
              <section className={s.block}>
                <label className={s.row}>
                  <input type="checkbox" checked={carry} onChange={(e) => setCarry(e.target.checked)} />
                  {C.carry}
                </label>
                {launch ? (
                  <details>
                    <summary>{D.preview}</summary>
                    <pre className={s.files}>{data.contextPreview}</pre>
                  </details>
                ) : (
                  <pre className={s.files}>{data.contextPreview}</pre>
                )}
              </section>
            )}
          </>
        )}
        {start.isError && <ErrorState error={start.error} />}
      </div>
    </Dialog>
  );
}
