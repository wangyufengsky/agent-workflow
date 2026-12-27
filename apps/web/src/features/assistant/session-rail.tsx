import { type AssistantConversationDTO, type ProjectDTO, TaskStatus } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useRouterState } from '@tanstack/react-router';
import { type ReactNode, useEffectEvent, useId, useLayoutEffect, useRef, useState } from 'react';
import { ROUTES } from '../../app/routes.ts';
import { Drawer } from '../../components/drawer.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { IconButton } from '../../components/icon-button.tsx';
import { ASSISTANT_COPY as A } from '../../copy/assistant.ts';
import { SESSION_COPY as S } from '../../copy/sessions.ts';
import { WORKBENCH_COPY as C } from '../../copy/workbench.ts';
import { useUiStore } from '../../state/ui.store.ts';
import { projectsQuery } from '../projects/projects.queries.ts';
import { conversationsQuery } from './assistant.queries.ts';
import { useAssistantPage } from './assistant-page.ts';
import { allCollaborationsQuery } from './collaboration.queries.ts';
import { kindOf, requests, stateOf } from './collaboration-status.ts';
import { WorkspaceDialog } from './development-workspaces.tsx';
import styles from './session-rail.module.css';
import {
  NestedDelegationRow,
  NestedWorkRow,
  ProjectRow,
  SessionRow,
  status as sessionStatus,
  type TreeToggleState,
} from './session-rows.tsx';
import { useVisitSession } from './session-search.ts';
import { useOpenWork, type Work } from './work-navigation.ts';
import { WorkspaceOverview } from './workspace-activity.tsx';
import { currentTab, useWorkbench } from './workspace-state.ts';

export { useSessionSearch } from './session-search.ts';

const LIMIT = 5;

function useProjectPins() {
  const key = 'aw.projects.pinned';
  const [pins, setPins] = useState(() => new Set((localStorage.getItem(key) ?? '').split(',').filter(Boolean)));
  return {
    pins,
    toggle(id: string) {
      const next = new Set(pins);
      if (!next.delete(id)) next.add(id);
      localStorage.setItem(key, [...next].join(','));
      setPins(next);
    },
  };
}

export function useSessionRail(onVisit: () => void) {
  const projects = useQuery(projectsQuery);
  const query = useQuery(conversationsQuery);
  const collaborations = useQuery(allCollaborationsQuery);
  const navigate = useNavigate();
  const visit = useVisitSession();
  const location = useRouterState({ select: (s) => s.location });
  const search = location.search;
  const [development, selectProject] = useState<string>();
  const [archived, setArchive] = useState(false);
  const sortId = useId();
  const sortMenu = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLElement>(null);
  const [nameOrder, sort] = useState(() => localStorage.getItem('aw.projects.sort') === 'name');
  const { pins, toggle } = useProjectPins();
  const [closed, fold] = useState<Record<string, boolean>>({});
  const [nestedOverrides, setNestedOverrides] = useState<Record<string, boolean>>({});
  const [full, expand] = useState<string[]>([]);
  const all = query.data ?? [];
  const chats = new Map(all.map((c) => [c.id, c]));
  const page = useAssistantPage().params;
  const openWork = useOpenWork();
  const selected =
    location.pathname === ROUTES.home && search.conversation ? chats.get(search.conversation) : undefined;
  const view = useWorkbench(selected?.id ?? '');
  const tab = view.open ? currentTab(view) : undefined;
  const work = (collaborations.data?.items ?? []).filter((item): item is Work => item.kind !== 'specialist');
  const active = work.find((item) => {
    if (selected)
      return (
        item.conversationId === selected.id && tab && 'id' in tab && tab.kind === kindOf(item) && tab.id === item.id
      );
    return (
      (item.kind === 'design' && page.designId === item.id) ||
      (item.kind === 'git_review' && page.gitReviewId === item.id) ||
      (item.kind === 'initiative' && page.initiativeId === item.id) ||
      (item.kind === 'batch' && page.batchId === item.id) ||
      (item.kind === 'schedule' && page.scheduleId === item.id) ||
      (item.kind === 'deck' && page.deckId === item.id) ||
      (item.kind === 'knowledge_conversation' && page.knowledgeConversationId === item.id) ||
      (item.kind === 'task' && page.taskId === item.id)
    );
  });
  let current = active ? chats.get(active.conversationId) : selected;
  const ancestors = new Set<string>();
  if (active && current) ancestors.add(current.id);
  while (current?.delegationParentId) {
    ancestors.add(current.delegationParentId);
    current = chats.get(current.delegationParentId);
  }
  // 子会话沿用会话列表的顺序。委派只为它补充状态、项目和入口，清理后才单列结果。
  const jobs = new Map(work.filter((item) => item.kind === 'delegation').map((item) => [item.childId, item]));
  const children = Map.groupBy(
    all.filter((c) => !c.archived && c.delegationParentId),
    (c) => c.delegationParentId,
  );
  const materials = Map.groupBy(
    work.filter((item) => item.kind !== 'delegation' || (item.removed && !chats.has(item.childId))),
    (item) => item.conversationId,
  );

  type SessionTree = {
    branches: { child: AssistantConversationDTO; job: ReturnType<typeof jobs.get>; nested: SessionTree | undefined }[];
    items: Work[];
    hasSelected: boolean;
    toggle: TreeToggleState;
  };
  function treeStateFor(parentId: string): SessionTree | undefined {
    const delegations = children.get(parentId) ?? [];
    const items = materials.get(parentId) ?? [];
    const count = delegations.length + items.length;
    if (!count) return;
    let pending = 0;
    let waiting = false;
    let live = false;
    const branches = delegations.map((child) => {
      const job = jobs.get(child.id);
      const nested = treeStateFor(child.id);
      const tone = sessionStatus(child)?.tone;
      pending += (job ? requests(job, child) : 0) + (nested?.toggle.pending ?? 0);
      if (tone === 'waiting' || nested?.toggle.waiting) waiting = true;
      if (tone === 'running' || tone === 'queued' || child.delegationActive || nested?.toggle.live) live = true;
      return { child, job, nested };
    });
    for (const item of items) {
      pending += requests(item);
      const state = stateOf(item);
      if (state === 'waiting') waiting = true;
      if (state === 'active' && item.status !== TaskStatus.Draft) live = true;
    }
    const hasSelected = ancestors.has(parentId);
    const expanded = nestedOverrides[parentId] ?? (parentId === selected?.id || hasSelected);
    return {
      branches,
      items,
      hasSelected,
      toggle: {
        count,
        expanded,
        live,
        waiting,
        pending,
        toggle: () => setNestedOverrides((prev) => ({ ...prev, [parentId]: !expanded })),
      },
    };
  }

  const main = all.filter((c) => !c.delegationParentId && !c.archived);
  const pinned = main.filter((c) => c.pinned);
  const grouped = Map.groupBy(
    main.filter((c) => !c.pinned),
    (c) => c.projectId,
  );
  const pinnedByProject = Map.groupBy(pinned, (c) => c.projectId);
  const projectList = [...(projects.data ?? [])].sort(
    (a, b) =>
      Number(pins.has(b.id)) - Number(pins.has(a.id)) || (nameOrder ? a.name.localeCompare(b.name, 'zh-CN') : 0),
  );
  const owners = new Map(projectList.map((p) => [p.id, p.name]));
  const names = Map.groupBy(projectList, (p) => p.name);
  const deleted = [...grouped].flatMap(([id, rows]) => (id !== null && !owners.has(id) ? rows : []));
  const archive = all.filter((c) => c.archived);
  const projectId = current?.projectId;
  const more = projectId != null && (grouped.get(projectId)?.findIndex((c) => c.id === current?.id) ?? -1) >= LIMIT;
  // 同一会话的再次搜索也是一次定位。工作标签按对象切换，后台刷新和列表重排不撤销手动折叠。
  const target = current && !current.archived ? (active ? `${active.kind}:${active.id}` : location) : undefined;
  const section = current?.pinned ? C.pinned : projectId ? S.project : S.ordinary;
  const reveal = useEffectEvent(() => {
    if (projectId && more) expand((ids) => (ids.includes(projectId) ? ids : [...ids, projectId]));
    if (ancestors.size)
      setNestedOverrides((prev) => Object.fromEntries(Object.entries(prev).filter(([id]) => !ancestors.has(id))));
  });
  useLayoutEffect(() => {
    if (!target) return;
    fold((ids) => ({ ...ids, [section]: false, ...(projectId && { [projectId]: false }) }));
    reveal();
  }, [target, section, projectId]);
  const visible =
    target &&
    projects.isSuccess &&
    !closed[section] &&
    !(projectId && closed[projectId]) &&
    (!more || (projectId && full.includes(projectId)))
      ? target
      : undefined;
  useLayoutEffect(() => {
    if (visible) list.current?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: 'nearest' });
  }, [visible]);
  function start(id: string | null) {
    onVisit();
    void navigate({
      to: ROUTES.home,
      search: { assistant: true, assistantProjectId: id ?? undefined, projectId: id ?? undefined },
    });
    useUiStore.getState().focusHomeInput();
  }
  function renderNested({ branches, items }: SessionTree): ReactNode {
    return (
      <div className={styles.treeChildren} data-testid="related-work">
        {branches.map(({ child, job, nested }) => (
          <div key={child.id} className={styles.treeNode}>
            <NestedDelegationRow
              c={child}
              job={job}
              onVisit={onVisit}
              selected={
                active ? active.kind === 'delegation' && active.childId === child.id : child.id === selected?.id
              }
              ancestor={nested?.hasSelected}
              treeToggle={nested?.toggle}
              visit={() => {
                onVisit();
                if (job) openWork(job);
                else visit(child.id, undefined, { original: true });
              }}
            />
            {nested?.toggle.expanded && renderNested(nested)}
          </div>
        ))}
        {items.map((item) => (
          <NestedWorkRow
            key={`${item.kind}:${item.id}`}
            item={item}
            active={active === item}
            onVisit={onVisit}
            open={() => {
              onVisit();
              openWork(item);
            }}
          />
        ))}
      </div>
    );
  }
  function row(c: AssistantConversationDTO) {
    const nested = c.archived ? undefined : treeStateFor(c.id);
    const mainRow = (
      <SessionRow
        key={c.id}
        c={c}
        selected={c.id === selected?.id && !active}
        ancestor={nested?.hasSelected}
        owner={
          c.pinned || c.archived
            ? c.projectId
              ? (owners.get(c.projectId) ?? A.deletedProject)
              : S.ordinary
            : undefined
        }
        treeToggle={nested?.toggle}
        visit={() => {
          setArchive(false);
          onVisit();
          visit(c.id);
        }}
      />
    );
    if (!nested) return mainRow;
    return (
      <div key={c.id} className={styles.treeNode}>
        {mainRow}
        {nested.toggle.expanded && renderNested(nested)}
      </div>
    );
  }
  const collapse = (id: string, expanded = !closed[id]) => fold((ids) => ({ ...ids, [id]: expanded }));
  function group(label: string, body: ReactNode, extra?: ReactNode) {
    return (
      <section key={label}>
        <div className={styles.group}>
          <h3>
            <button type="button" onClick={() => collapse(label)} aria-expanded={!closed[label]}>
              {label}
              <Icon name={closed[label] ? 'chevRight' : 'chevDown'} size="sm" />
            </button>
          </h3>
          {extra}
        </div>
        {!closed[label] && body}
      </section>
    );
  }
  function project(p: ProjectDTO) {
    const children = grouped.get(p.id) ?? [];
    const expanded = !(closed[p.id] ?? children.length === 0);
    const showAll = full.includes(p.id);
    return (
      <section key={p.id} aria-label={p.name}>
        <ProjectRow
          project={p}
          duplicate={(names.get(p.name)?.length ?? 0) > 1}
          count={children.length + (pinnedByProject.get(p.id)?.length ?? 0)}
          expanded={expanded}
          toggle={() => collapse(p.id, expanded)}
          pinned={pins.has(p.id)}
          pin={() => toggle(p.id)}
          start={() => start(p.id)}
          develop={() => selectProject(p.id)}
          visit={onVisit}
        />
        {expanded && (
          <>
            {!children.length ? (
              <button type="button" className={styles.more} onClick={() => start(p.id)}>
                <Icon name="plus" size="sm" />
                {S.new}
              </button>
            ) : (
              children.slice(0, showAll ? undefined : LIMIT).map(row)
            )}
            {children.length > LIMIT && (
              <button
                type="button"
                className={styles.more}
                aria-expanded={showAll}
                onClick={() => expand((ids) => (showAll ? ids.filter((k) => k !== p.id) : [...ids, p.id]))}
              >
                {showAll ? S.less : S.more(children.length - LIMIT)}
              </button>
            )}
          </>
        )}
      </section>
    );
  }
  const folded = projectList.length > 0 && projectList.every((p) => closed[p.id] ?? !grouped.has(p.id));
  return {
    newConversation: () =>
      start(
        selected
          ? selected.projectId
          : (search.assistantProjectId ?? (search.assistant ? null : (search.projectId ?? null))),
      ),
    archive: () => setArchive(true),
    develop: () => {
      const id = selected?.projectId ?? search.assistantProjectId ?? search.projectId ?? projectList[0]?.id;
      if (id) selectProject(id);
      else void navigate({ to: ROUTES.projects });
    },
    sort: (
      <>
        <IconButton icon="sliders" label={S.sort} popoverTarget={sortId} />
        <div ref={sortMenu} id={sortId} popover="auto" className={styles.menu}>
          {[false, true].map((byName) => (
            <button
              type="button"
              key={String(byName)}
              aria-pressed={byName === nameOrder}
              onClick={() => {
                sort(byName);
                localStorage.setItem('aw.projects.sort', byName ? 'name' : 'original');
                sortMenu.current?.hidePopover();
              }}
            >
              {byName ? S.byName : S.original}
              {byName === nameOrder && <Icon name="check" size="sm" />}
            </button>
          ))}
          <button
            type="button"
            disabled={!projectList.length}
            onClick={() => {
              fold((ids) => ({
                ...ids,
                [S.project]: false,
                ...Object.fromEntries(projectList.map((p) => [p.id, !folded])),
              }));
              expand([]);
              sortMenu.current?.hidePopover();
            }}
          >
            {folded ? S.expandProjects : S.collapseProjects}
          </button>
        </div>
      </>
    ),
    rail: (
      <aside ref={list} className={styles.list} aria-label={C.sessions}>
        {query.isError && <ErrorState error={query.error} onRetry={() => void query.refetch()} />}
        {projects.isError && <ErrorState error={projects.error} onRetry={() => void projects.refetch()} />}
        {!!pinned.length && group(C.pinned, pinned.map(row))}
        {group(
          S.project,
          <>
            {projectList.map(project)}
            {projects.isSuccess && !projectList.length && (
              <Link className={styles.more} to={ROUTES.projects} onClick={onVisit}>
                {S.manage}
              </Link>
            )}
          </>,
          projectList.length > 0 && (
            <Link to={ROUTES.projects} aria-label={S.manage} title={S.manage} onClick={onVisit}>
              <Icon name="plus" size="sm" />
            </Link>
          ),
        )}
        {group(
          S.ordinary,
          grouped.get(null)?.map(row),
          <>
            <WorkspaceOverview project={{ id: null, label: C.general }} onVisit={onVisit} />
            <IconButton icon="plus" label={C.newGeneral} onClick={() => start(null)} />
          </>,
        )}
        {projects.isSuccess && !!deleted.length && group(A.deletedProject, deleted.map(row))}
      </aside>
    ),
    dialogs: (
      <>
        {development && (
          <WorkspaceDialog
            initialProjectId={development}
            close={() => {
              selectProject(undefined);
              onVisit();
            }}
          />
        )}
        <Drawer open={archived} onOpenChange={setArchive} title={S.archived}>
          {!archive.length && query.isSuccess ? <p className="hint">{S.noArchives}</p> : archive.map(row)}
          {query.isError && <ErrorState error={query.error} />}
        </Drawer>
      </>
    ),
  };
}
