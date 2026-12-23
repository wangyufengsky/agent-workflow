import type { AssistantConversationDTO, ProjectDTO } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useRouterState } from '@tanstack/react-router';
import { type ReactNode, useId, useLayoutEffect, useRef, useState } from 'react';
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
import { allCollaborationsQuery } from './collaboration.queries.ts';
import { openCollaboration } from './collaboration-status.ts';
import { WorkspaceDialog } from './development-workspaces.tsx';
import { waitingFor } from './reading-position.ts';
import styles from './session-rail.module.css';
import {
  knowledgeTone,
  NestedDelegationRow,
  type NestedKnowledgeItem,
  NestedKnowledgeRow,
  ProjectRow,
  SessionRow,
  status as sessionStatus,
} from './session-rows.tsx';
import { useVisitSession } from './session-search.ts';
import { WorkspaceOverview } from './workspace-activity.tsx';
import { tabKey, useWorkbench } from './workspace-state.ts';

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
  const selected = search.conversation ? chats.get(search.conversation) : undefined;
  let current = selected;
  while (current?.delegationParentId) current = chats.get(current.delegationParentId);
  const activeParentWorkbench = useWorkbench(current?.id ?? '');
  const activeKnowledgeId = (() => {
    const activeTab = activeParentWorkbench.tabs.find((t) => tabKey(t) === activeParentWorkbench.active);
    return activeTab?.kind === 'knowledge' ? activeTab.id : undefined;
  })();
  const childDelegations = new Map<string, AssistantConversationDTO[]>();
  for (const c of all) {
    if (c.archived || !c.delegationParentId) continue;
    const bucket = childDelegations.get(c.delegationParentId);
    if (bucket) bucket.push(c);
    else childDelegations.set(c.delegationParentId, [c]);
  }
  const knowledgeByParent = new Map<string, NestedKnowledgeItem[]>();
  const knowledgeDedup = new Map<string, NestedKnowledgeItem>();
  for (const item of collaborations.data?.items ?? []) {
    if (item.kind !== 'knowledge_conversation') continue;
    const key = `${item.conversationId}:${item.id}`;
    const prev = knowledgeDedup.get(key);
    if (!prev || prev.updatedAt < item.updatedAt) knowledgeDedup.set(key, item);
  }
  for (const item of knowledgeDedup.values()) {
    const bucket = knowledgeByParent.get(item.conversationId);
    if (bucket) bucket.push(item);
    else knowledgeByParent.set(item.conversationId, [item]);
  }
  for (const items of knowledgeByParent.values()) items.sort((a, b) => b.updatedAt - a.updatedAt);

  function subtreeMeta(parentId: string, seen: Set<string>): { live: boolean; waiting: boolean; hasSelected: boolean } {
    let live = false;
    let waiting = false;
    let hasSelected = false;
    if (seen.has(parentId)) return { live, waiting, hasSelected };
    const nextSeen = new Set(seen);
    nextSeen.add(parentId);
    for (const child of childDelegations.get(parentId) ?? []) {
      if (child.id === selected?.id) hasSelected = true;
      const st = sessionStatus(child);
      if (st?.tone === 'running' || child.delegationActive) live = true;
      if (st?.tone === 'waiting') waiting = true;
      const nested = subtreeMeta(child.id, nextSeen);
      if (nested.live) live = true;
      if (nested.waiting) waiting = true;
      if (nested.hasSelected) hasSelected = true;
    }
    for (const item of knowledgeByParent.get(parentId) ?? []) {
      const tone = knowledgeTone(item);
      if (tone === 'running') live = true;
      if (tone === 'waiting') waiting = true;
    }
    return { live, waiting, hasSelected };
  }

  function treeStateFor(parentId: string, seen: Set<string>) {
    const delegations = childDelegations.get(parentId) ?? [];
    const knowledge = knowledgeByParent.get(parentId) ?? [];
    const count = delegations.length + knowledge.length;
    if (!count) return undefined;
    const meta = subtreeMeta(parentId, seen);
    const defaultExpanded = parentId === selected?.id || meta.hasSelected || meta.live || meta.waiting;
    const expanded = nestedOverrides[parentId] ?? defaultExpanded;
    return {
      delegations,
      knowledge,
      hasSelected: meta.hasSelected,
      toggle: {
        count,
        expanded,
        live: meta.live,
        waiting: meta.waiting,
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
  // 只在定位的会话或归组变化时揭示目标。用户主动折叠后，后台更新不能把分组重新打开。
  const target = current && !current.archived ? location : undefined;
  const section = current?.pinned ? C.pinned : projectId ? S.project : S.ordinary;
  useLayoutEffect(() => {
    if (!target) return;
    fold((ids) => ({ ...ids, [section]: false, ...(projectId && { [projectId]: false }) }));
    if (projectId && more) expand((ids) => (ids.includes(projectId) ? ids : [...ids, projectId]));
  }, [target, section, projectId, more]);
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
  function renderNested(
    delegations: AssistantConversationDTO[],
    knowledge: NestedKnowledgeItem[],
    seen: Set<string>,
  ): ReactNode {
    return (
      <div className={styles.treeChildren}>
        {delegations.map((child) => {
          if (seen.has(child.id)) return null;
          const nextSeen = new Set(seen);
          nextSeen.add(child.id);
          const nested = treeStateFor(child.id, nextSeen);
          const node = (
            <NestedDelegationRow
              key={child.id}
              c={child}
              selected={child.id === selected?.id}
              ancestor={nested?.hasSelected}
              treeToggle={nested?.toggle}
              visit={() => {
                setArchive(false);
                onVisit();
                void navigate({ to: ROUTES.home, search: { conversation: child.id, original: true } });
              }}
            />
          );
          if (!nested) return node;
          return (
            <div key={child.id} className={styles.treeNode}>
              {node}
              {nested.toggle.expanded && renderNested(nested.delegations, nested.knowledge, nextSeen)}
            </div>
          );
        })}
        {knowledge.map((item) => (
          <NestedKnowledgeRow
            key={`knowledge:${item.id}`}
            item={item}
            active={current?.id === item.conversationId && activeKnowledgeId === item.id}
            open={() => {
              setArchive(false);
              onVisit();
              void navigate({ to: ROUTES.home, search: { conversation: item.conversationId, original: true } });
              openCollaboration(item, item.inboxIds[0]);
            }}
          />
        ))}
      </div>
    );
  }
  function row(c: AssistantConversationDTO) {
    const nested = c.archived ? undefined : treeStateFor(c.id, new Set([c.id]));
    const mainRow = (
      <SessionRow
        key={c.id}
        c={c}
        selected={c.id === selected?.id}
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
          visit(c.id, waitingFor(c));
        }}
      />
    );
    if (!nested) return mainRow;
    return (
      <div key={c.id} className={styles.treeNode}>
        {mainRow}
        {nested.toggle.expanded && renderNested(nested.delegations, nested.knowledge, new Set([c.id]))}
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
