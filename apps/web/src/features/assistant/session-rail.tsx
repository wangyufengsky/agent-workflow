import {
  ASSISTANT_TITLE_MAX_CHARS,
  type AssistantConversationDTO,
  AssistantTurnStatus,
  searchConversationsOp,
} from '@aw/shared';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useNavigate, useRouterState } from '@tanstack/react-router';
import { type Ref, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { Drawer } from '../../components/drawer.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { IconButton } from '../../components/icon-button.tsx';
import { ASSISTANT_COPY as A } from '../../copy/assistant.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { DEVELOPMENT_COPY as D } from '../../copy/development.ts';
import { WORKBENCH_COPY as C } from '../../copy/workbench.ts';
import { ACTIVITY_COPY as W } from '../../copy/workspace-activity.ts';
import { useUiStore } from '../../state/ui.store.ts';
import { projectsQuery } from '../projects/projects.queries.ts';
import { conversationsQuery, useDeleteConversation, useUpdateConversation } from './assistant.queries.ts';
import { titleOf } from './conversation-menu.tsx';
import { WorkspaceDialog } from './development-workspaces.tsx';
import { usePane, usePanelOpen, useWide } from './pane.tsx';
import { locateMessage, waitingFor } from './reading-position.ts';
import styles from './session-rail.module.css';
import { WorkspaceOverview, waitingToWrite } from './workspace-activity.tsx';

function SessionActions({ conversation: c, removed }: { conversation: AssistantConversationDTO; removed: () => void }) {
  const menu = useRef<HTMLDivElement>(null);
  const id = useId();
  const [dialog, setDialog] = useState<'rename' | 'delete' | null>(null);
  const [title, setTitle] = useState('');
  const update = useUpdateConversation();
  const remove = useDeleteConversation();
  const close = () => setDialog(null);
  const items = [
    {
      label: C.rename,
      run: () => {
        setTitle(c.title);
        setDialog('rename');
      },
    },
    { label: c.pinned ? C.unpin : C.pin, run: () => update.mutate({ id: c.id, pinned: !c.pinned }) },
    { label: c.archived ? C.restore : C.archive, run: () => update.mutate({ id: c.id, archived: !c.archived }) },
    { label: A.deleteConversation, run: () => setDialog('delete') },
  ];
  return (
    <>
      <IconButton icon="more" label={C.more(titleOf(c))} popoverTarget={id} className={styles.options} />
      <div ref={menu} id={id} popover="auto" className={styles.menu}>
        {items.map((item) => (
          <button
            type="button"
            key={item.label}
            onClick={() => {
              menu.current?.hidePopover();
              item.run();
            }}
          >
            {item.label}
          </button>
        ))}
      </div>
      {update.isError && !dialog && <ErrorState error={update.error} />}
      {dialog === 'rename' && (
        <Dialog open onOpenChange={close} title={C.rename}>
          <form
            className="col"
            onSubmit={(e) => {
              e.preventDefault();
              update.mutate({ id: c.id, title }, { onSuccess: close });
            }}
          >
            <input
              className="input"
              aria-label={C.rename}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              maxLength={ASSISTANT_TITLE_MAX_CHARS}
            />
            {update.isError && <ErrorState error={update.error} />}
            <Button type="submit" variant="primary" pending={update.isPending} disabled={!title.trim()}>
              {COMMON_COPY.save}
            </Button>
          </form>
        </Dialog>
      )}
      {dialog === 'delete' && (
        <Dialog
          open
          onOpenChange={close}
          title={A.deleteConversation}
          description={titleOf(c)}
          footer={
            <Button
              variant="danger"
              pending={remove.isPending}
              onClick={() => remove.mutate(c.id, { onSuccess: removed })}
            >
              {A.deleteConversation}
            </Button>
          }
        >
          <p>{A.deleteConfirm}</p>
          {remove.isError && <ErrorState error={remove.error} />}
        </Dialog>
      )}
    </>
  );
}

function status(c: AssistantConversationDTO) {
  if (waitingFor(c)) return C.waiting;
  if (waitingToWrite(c)) return W.waiting;
  if (c.queuePosition !== null) return C.queued;
  if (c.writeOwnerId) return W.writing;
  if (c.busy) return C.running;
  const state = c.usage.latest?.status;
  if (
    state === AssistantTurnStatus.Failed ||
    state === AssistantTurnStatus.TimedOut ||
    state === AssistantTurnStatus.Interrupted
  )
    return C.failed;
  return null;
}

function Sessions({ onVisit, search }: { onVisit: () => void; search: Ref<HTMLInputElement> }) {
  const [development, selectProject] = useState<string>();
  const projects = useQuery(projectsQuery);
  const query = useQuery(conversationsQuery);
  const navigate = useNavigate();
  const active = useRouterState({ select: (s) => s.location.search.conversation });
  const [text, setText] = useState('');
  const q = text.trim();
  const results = useInfiniteQuery({
    queryKey: ['assistant', 'search', q],
    enabled: q !== '',
    initialPageParam: 0,
    queryFn: ({ pageParam }) => callOperation(searchConversationsOp, { q, offset: pageParam }),
    getNextPageParam: (page) => page.nextOffset,
  });
  const all = query.data ?? [];
  const byId = new Map(all.map((c) => [c.id, c]));
  const chats = Map.groupBy(
    all.filter((c) => !c.pinned && !c.archived),
    (c) => c.projectId,
  );
  function start(projectId: string | null) {
    onVisit();
    void navigate({
      to: ROUTES.home,
      search: { assistant: true, assistantProjectId: projectId ?? undefined, projectId: projectId ?? undefined },
    });
    useUiStore.getState().focusHomeInput();
  }
  function select(id: string, key?: string) {
    onVisit();
    if (key) locateMessage(id, key);
    void navigate({ to: ROUTES.home, search: { conversation: id } });
  }
  function row(c: AssistantConversationDTO) {
    const label = status(c);
    return (
      <div key={c.id} className={styles.item} data-active={c.id === active || undefined}>
        <button
          type="button"
          className={styles.select}
          title={[
            titleOf(c),
            c.workspace?.branch && D.original(c.workspace.branch),
            c.workspace?.directory,
            c.usage.latest?.model,
          ]
            .filter(Boolean)
            .join('\n')}
          aria-current={c.id === active ? 'page' : undefined}
          onClick={() => select(c.id, waitingFor(c))}
        >
          <span className="ellipsis">{titleOf(c)}</span>
          {label && <small>{label}</small>}
        </button>
        <SessionActions
          conversation={c}
          removed={() => {
            if (c.id === active) start(null);
          }}
        />
      </div>
    );
  }
  function group(label: string, items: AssistantConversationDTO[], projectId?: string | null) {
    if (!items.length && projectId === undefined) return null;
    return (
      <section key={projectId ?? label}>
        <div className={styles.group}>
          <h3 className="ellipsis">{label}</h3>
          {projectId !== undefined && <WorkspaceOverview project={{ id: projectId, label }} onVisit={onVisit} />}
          {projectId && (
            <IconButton icon="branch" label={D.developIn(label)} onClick={() => selectProject(projectId)} />
          )}
          {projectId !== undefined && (
            <IconButton
              icon="plus"
              label={projectId === null ? C.newGeneral : C.newIn(label)}
              onClick={() => start(projectId)}
            />
          )}
        </div>
        {items.map(row)}
      </section>
    );
  }
  const archived = all.filter((c) => c.archived);
  const known = new Set(projects.data?.map((p) => p.id));
  const deleted = [...chats].flatMap(([id, items]) => (id !== null && !known.has(id) ? items : []));
  const hits = results.data?.pages.flatMap((page) => page.items).filter((hit) => byId.has(hit.id)) ?? [];
  return (
    <div className={styles.list}>
      {development && (
        <WorkspaceDialog
          initialProjectId={development}
          close={() => {
            selectProject(undefined);
            onVisit();
          }}
        />
      )}
      <input
        className="input"
        ref={search}
        type="search"
        value={text}
        placeholder={C.search}
        aria-label={C.search}
        onChange={(e) => setText(e.target.value)}
      />
      {query.isError && <ErrorState error={query.error} onRetry={() => void query.refetch()} />}
      {projects.isError && <ErrorState error={projects.error} onRetry={() => void projects.refetch()} />}
      {q ? (
        <>
          {results.isPending && <p className="hint">{COMMON_COPY.loading}</p>}
          {results.isError && <ErrorState error={results.error} onRetry={() => void results.refetch()} />}
          {results.isSuccess && !hits.length && <p className="hint">{C.noMatches}</p>}
          {hits.map((hit) => {
            const c = byId.get(hit.id);
            return (
              c && (
                <button
                  type="button"
                  key={`${hit.id}:${hit.seq}`}
                  className={styles.hit}
                  onClick={() => select(hit.id, hit.seq === null ? undefined : (hit.partId ?? String(hit.seq)))}
                >
                  <span className="ellipsis">{titleOf(c)}</span>
                  {hit.seq !== null && <small>{hit.snippet}</small>}
                </button>
              )
            );
          })}
          {results.hasNextPage && (
            <Button pending={results.isFetchingNextPage} onClick={() => void results.fetchNextPage()}>
              {COMMON_COPY.loadMore}
            </Button>
          )}
        </>
      ) : (
        <>
          {group(
            C.pinned,
            all.filter((c) => c.pinned && !c.archived),
          )}
          {group(C.general, chats.get(null) ?? [], null)}
          {projects.data?.map((p) => group(p.name, chats.get(p.id) ?? [], p.id))}
          {projects.isSuccess && group(A.deletedProject, deleted)}
          {archived.length > 0 && (
            <details>
              <summary>
                {C.archived} · {archived.length}
              </summary>
              {archived.map(row)}
            </details>
          )}
          {query.isSuccess && !all.length && <p className="hint">{C.noMessages}</p>}
        </>
      )}
    </div>
  );
}

export function useSessionRail() {
  const wide = useWide(1100);
  const [expanded, setExpanded] = usePanelOpen('aw.sessions.open', window.innerWidth >= 1400);
  const [drawer, setDrawer] = useState(false);
  const open = wide ? expanded : drawer;
  const search = useRef<HTMLInputElement>(null);
  const [focus, setFocus] = useState(false);
  useEffect(() => {
    const show = () => {
      if (wide) setExpanded(true);
      else setDrawer(true);
      setFocus(true);
    };
    window.addEventListener('aw:show-sessions', show);
    return () => window.removeEventListener('aw:show-sessions', show);
  }, [wide, setExpanded]);
  useLayoutEffect(() => {
    if (open && focus) {
      search.current?.focus();
      setFocus(false);
    }
  }, [open, focus]);
  const pane = usePane('sessions', 248, 192, 380);
  return {
    toggle: (
      <Button
        icon="list"
        variant="ghost"
        size="sm"
        aria-expanded={open}
        aria-label={open ? C.hideSessions : C.showSessions}
        title={open ? C.hideSessions : C.showSessions}
        onClick={() => (wide ? setExpanded(!expanded) : setDrawer(!drawer))}
      >
        {!open && C.sessions}
      </Button>
    ),
    rail: wide ? (
      expanded && (
        <aside className={styles.rail} style={{ width: pane.width }} aria-label={C.sessions}>
          <h2>{C.sessions}</h2>
          <Sessions search={search} onVisit={() => {}} />
          {pane.handle}
        </aside>
      )
    ) : (
      <Drawer title={C.sessions} open={drawer} onOpenChange={setDrawer}>
        <Sessions search={search} onVisit={() => setDrawer(false)} />
      </Drawer>
    ),
  };
}
