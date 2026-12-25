import { type AssistantConversationDTO, AssistantTurnStatus, type CollaborationDTO, type ProjectDTO } from '@aw/shared';
import { Link } from '@tanstack/react-router';
import { useId, useRef } from 'react';
import { ROUTES } from '../../app/routes.ts';
import { Icon } from '../../components/icon.tsx';
import { IconButton } from '../../components/icon-button.tsx';
import { COLLABORATION_COPY as COL } from '../../copy/collaboration.ts';
import { DEVELOPMENT_COPY as D } from '../../copy/development.ts';
import { SESSION_COPY as S } from '../../copy/sessions.ts';
import { WORKBENCH_COPY as C } from '../../copy/workbench.ts';
import { ACTIVITY_COPY as W } from '../../copy/workspace-activity.ts';
import { kindOf, progressOf, stateOf } from './collaboration-status.ts';
import { titleOf } from './conversation-menu.tsx';
import { waitingFor } from './reading-position.ts';
import { useSessionActions } from './session-actions.tsx';
import styles from './session-rail.module.css';
import { WorkMenu } from './work-menu.tsx';
import type { Work } from './work-navigation.ts';
import { WorkspaceOverview, waitingToWrite } from './workspace-activity.tsx';

type StatusTone = 'running' | 'waiting' | 'queued' | 'failed';
export type DelegationItem = Extract<CollaborationDTO, { kind: 'delegation' }>;
export type TreeToggleState = {
  count: number;
  expanded: boolean;
  live: boolean;
  waiting: boolean;
  pending: number;
  toggle: () => void;
};

function TreeToggle({ title, tree }: { title: string; tree: TreeToggleState }) {
  const waiting = tree.pending ? COL.requests(tree.pending) : tree.waiting && COL.waiting;
  const label = [COL.toggleNested(title, tree.count, tree.expanded), waiting, tree.live && C.running]
    .filter(Boolean)
    .join(' · ');
  return (
    <button
      type="button"
      className={styles.treeToggle}
      aria-expanded={tree.expanded}
      aria-label={label}
      title={label}
      data-live={tree.live || undefined}
      data-waiting={tree.waiting || undefined}
      onClick={tree.toggle}
    >
      <Icon name={tree.expanded ? 'chevDown' : 'chevRight'} size="sm" />
      <span>{tree.count}</span>
      {!tree.expanded && waiting && <span>{waiting}</span>}
      {!tree.expanded && tree.live && (waiting ? <span className={styles.statusDot} /> : <span>{C.running}</span>)}
    </button>
  );
}

export function status(c: AssistantConversationDTO): { label: string; tone: StatusTone } | null {
  if (waitingFor(c)) return { label: C.waiting, tone: 'waiting' };
  if (c.delegationWaiting) return { label: COL.waitingForReply, tone: 'waiting' };
  if (waitingToWrite(c)) return { label: W.waiting, tone: 'waiting' };
  if (c.queuePosition !== null) return { label: C.queued, tone: 'queued' };
  if (c.writeOwnerId) return { label: W.writing, tone: 'running' };
  if (c.busy) return { label: C.running, tone: 'running' };
  const state = c.usage.latest?.status;
  if (
    state === AssistantTurnStatus.Failed ||
    state === AssistantTurnStatus.TimedOut ||
    state === AssistantTurnStatus.Interrupted
  )
    return { label: C.failed, tone: 'failed' };
  return null;
}

export function SessionRow({
  c,
  selected,
  ancestor,
  owner,
  visit,
  treeToggle,
}: {
  c: AssistantConversationDTO;
  selected: boolean;
  ancestor?: boolean | undefined;
  owner?: string | undefined;
  visit: () => void;
  treeToggle?: TreeToggleState | undefined;
}) {
  const id = useId();
  const menu = useRef<HTMLDivElement>(null);
  const { items, dialogs } = useSessionActions(c);
  const state = status(c);
  const title = titleOf(c);
  return (
    <div className={styles.item} data-active={selected || undefined} data-ancestor={ancestor || undefined}>
      <button
        type="button"
        className={styles.select}
        title={[
          title,
          owner,
          c.workspace?.branch && D.original(c.workspace.branch),
          c.workspace?.directory,
          c.usage.latest?.model,
        ]
          .filter(Boolean)
          .join('\n')}
        aria-current={selected ? 'page' : undefined}
        onClick={visit}
      >
        <span className="ellipsis">{title}</span>
        {owner && <small className="ellipsis">{owner}</small>}
        {state && (
          <small className={styles.status} data-tone={state.tone}>
            {state.tone === 'running' && <span className={styles.statusDot} aria-hidden="true" />}
            {state.label}
          </small>
        )}
      </button>
      {treeToggle && <TreeToggle title={title} tree={treeToggle} />}
      <IconButton icon="more" label={C.more(title)} popoverTarget={id} className={styles.options} />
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
      {dialogs}
    </div>
  );
}

export function NestedDelegationRow({
  c,
  job,
  onVisit,
  selected,
  ancestor,
  visit,
  treeToggle,
}: {
  c: AssistantConversationDTO;
  job: DelegationItem | undefined;
  onVisit: () => void;
  selected: boolean;
  ancestor?: boolean | undefined;
  visit: () => void;
  treeToggle?: TreeToggleState | undefined;
}) {
  const state = status(c);
  const dotTone =
    state?.tone === 'waiting'
      ? 'waiting'
      : c.delegationActive || state?.tone === 'queued'
        ? 'running'
        : (state?.tone ?? 'done');
  const title = titleOf(c);
  const target = job?.targetProjectName;
  return (
    <div className={styles.treeItem} data-active={selected || undefined} data-ancestor={ancestor || undefined}>
      <button
        type="button"
        className={styles.treeRow}
        title={[title, target, state?.label].filter(Boolean).join(' · ')}
        aria-current={selected ? 'page' : undefined}
        onClick={visit}
      >
        <span className={styles.treeDot} data-tone={dotTone} aria-hidden="true" />
        <span className={styles.treeTitle}>
          <span className="ellipsis">{title}</span>
          {target && <small className="ellipsis">{target}</small>}
        </span>
        <span className={styles.treeTag}>{COL.nestedChild}</span>
      </button>
      {treeToggle && <TreeToggle title={title} tree={treeToggle} />}
      {job && <WorkMenu compact item={job} onVisit={onVisit} />}
    </div>
  );
}

export function NestedWorkRow({
  item,
  active,
  open,
  onVisit,
}: {
  item: Work;
  active: boolean;
  open: () => void;
  onVisit: () => void;
}) {
  const tone = stateOf(item);
  const kind = kindOf(item);
  const title = item.kind === 'task' ? `${item.key} ${item.title}` : item.title;
  const icon = { task: 'list', deck: 'slides', knowledge: 'book', delegation: 'team' } as const;
  const label = item.kind === 'delegation' ? COL.savedResult : COL.kindLabel[kind];
  return (
    <div className={styles.treeItem} data-active={active || undefined}>
      <button
        type="button"
        className={styles.treeRow}
        title={[title, progressOf(item)].join(' · ')}
        aria-current={active ? 'page' : undefined}
        onClick={open}
      >
        <span className={styles.treeIcon} data-tone={tone} aria-hidden="true">
          <Icon name={icon[kind]} size="sm" />
        </span>
        <span className={`${styles.treeTitle} ellipsis`}>{title}</span>
        <span className={styles.treeTag} data-kind={kind} data-waiting={tone === 'waiting' || undefined}>
          {item.inboxIds.length ? COL.requests(item.inboxIds.length) : label}
        </span>
      </button>
      <WorkMenu compact item={item} onVisit={onVisit} />
    </div>
  );
}

export function ProjectRow({
  project: p,
  count,
  expanded,
  toggle,
  pinned,
  pin,
  start,
  develop,
  visit,
  duplicate,
}: {
  project: ProjectDTO;
  count: number;
  expanded: boolean;
  toggle: () => void;
  pinned: boolean;
  pin: () => void;
  start: () => void;
  develop: () => void;
  visit: () => void;
  duplicate: boolean;
}) {
  const id = useId();
  const menu = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const close = () => menu.current?.hidePopover();
  const follow = () => {
    close();
    visit();
  };
  const show = () => {
    if (!menu.current?.matches(':popover-open')) opener.current?.click();
  };
  return (
    <div className={styles.item}>
      <button
        className={styles.project}
        onContextMenu={(e) => {
          e.preventDefault();
          show();
        }}
        type="button"
        aria-expanded={expanded}
        title={p.repoPath}
        onClick={toggle}
        onKeyDown={(e) => {
          if (e.key === 'ArrowRight' || e.key === 'ContextMenu') {
            e.preventDefault();
            show();
            menu.current?.querySelector('button')?.focus();
          }
        }}
      >
        <Icon name={expanded ? 'folder' : 'chevRight'} size="sm" />
        <span className="ellipsis">
          {p.name}
          {duplicate && <small className="ellipsis">{p.repoPath}</small>}
        </span>
        {pinned && <Icon name="target" size="sm" />}
        {count > 0 && (
          <span className={styles.projectCount} aria-hidden="true">
            {count}
          </span>
        )}
      </button>
      <IconButton icon="branch" label={D.developIn(p.name)} className={styles.options} onClick={develop} />
      <button
        ref={opener}
        type="button"
        popoverTarget={id}
        className={`icon-btn ${styles.options}`}
        aria-label={S.projectMenu(p.name)}
        title={S.projectMenu(p.name)}
      >
        <Icon name="more" />
      </button>
      <IconButton icon="plus" label={C.newIn(p.name)} className={styles.options} onClick={start} />
      <div ref={menu} id={id} popover="auto" className={styles.menu}>
        <div className={styles.info}>
          <strong>{p.name}</strong>
          <span>{S.conversations(count)}</span>
          <span>
            <Icon name="branch" size="sm" /> {p.hosting?.repo ?? p.slug} / {p.defaultBranch}
          </span>
          <span>
            <Icon name="folder" size="sm" /> {p.repoPath}
          </span>
        </div>
        <button
          type="button"
          onClick={() => {
            close();
            pin();
          }}
        >
          {pinned ? S.projectUnpin : S.projectPin}
        </button>
        <button
          type="button"
          onClick={() => {
            close();
            start();
          }}
        >
          {S.new}
        </button>
        <Link to={ROUTES.project} params={{ projectId: p.id }} hash="project-name" onClick={follow}>
          {S.edit}
        </Link>
        <Link to={ROUTES.project} params={{ projectId: p.id }} onClick={follow}>
          {S.details}
        </Link>
        <Link to={ROUTES.designs} search={{ projectId: p.id }} onClick={follow}>
          {S.design}
        </Link>
        <Link to={ROUTES.gitProject} params={{ projectId: p.id }} onClick={follow}>
          {S.git}
        </Link>
        <Link to={ROUTES.databases} search={{ projectId: p.id }} onClick={follow}>
          {S.database}
        </Link>
        <WorkspaceOverview project={{ id: p.id, label: p.name }} onVisit={visit} menu={menu} />
      </div>
    </div>
  );
}
