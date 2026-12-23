import {
  type AssistantConversationDTO,
  AssistantTurnStatus,
  type CollaborationDTO,
  KnowledgeTurnStatus,
  type ProjectDTO,
} from '@aw/shared';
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
import { titleOf } from './conversation-menu.tsx';
import { waitingFor } from './reading-position.ts';
import { useSessionActions } from './session-actions.tsx';
import styles from './session-rail.module.css';
import { WorkspaceOverview, waitingToWrite } from './workspace-activity.tsx';

type StatusTone = 'running' | 'waiting' | 'queued' | 'failed';
export type NestedKnowledgeItem = Extract<CollaborationDTO, { kind: 'knowledge_conversation' }>;

export function status(c: AssistantConversationDTO): { label: string; tone: StatusTone } | null {
  if (waitingFor(c)) return { label: C.waiting, tone: 'waiting' };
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

export function knowledgeTone(item: NestedKnowledgeItem): 'running' | 'waiting' | 'failed' | 'done' {
  if (item.inboxIds.length > 0) return 'waiting';
  if (item.status === KnowledgeTurnStatus.Researching) return 'running';
  if (item.status === KnowledgeTurnStatus.Failed) return 'failed';
  return 'done';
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
  treeToggle?:
    | {
        count: number;
        expanded: boolean;
        live: boolean;
        waiting: boolean;
        toggle: () => void;
      }
    | undefined;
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
      {treeToggle && (
        <button
          type="button"
          className={styles.treeToggle}
          aria-expanded={treeToggle.expanded}
          aria-label={COL.toggleNested(title, treeToggle.count, treeToggle.expanded)}
          title={COL.toggleNested(title, treeToggle.count, treeToggle.expanded)}
          data-live={treeToggle.live || undefined}
          data-waiting={treeToggle.waiting || undefined}
          onClick={treeToggle.toggle}
        >
          <Icon name={treeToggle.expanded ? 'chevDown' : 'chevRight'} size="sm" />
          <span>{treeToggle.count}</span>
        </button>
      )}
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
  selected,
  ancestor,
  visit,
  treeToggle,
}: {
  c: AssistantConversationDTO;
  selected: boolean;
  ancestor?: boolean | undefined;
  visit: () => void;
  treeToggle?:
    | {
        count: number;
        expanded: boolean;
        live: boolean;
        waiting: boolean;
        toggle: () => void;
      }
    | undefined;
}) {
  const state = status(c);
  const dotTone =
    state?.tone === 'running' || c.delegationActive
      ? 'running'
      : state?.tone === 'waiting'
        ? 'waiting'
        : state?.tone === 'failed'
          ? 'failed'
          : 'done';
  const title = titleOf(c);
  return (
    <div className={styles.treeItem} data-active={selected || undefined} data-ancestor={ancestor || undefined}>
      <button
        type="button"
        className={styles.treeRow}
        title={title}
        aria-current={selected ? 'page' : undefined}
        onClick={visit}
      >
        <span className={styles.treeDot} data-tone={dotTone} aria-hidden="true" />
        <span className="ellipsis">{title}</span>
        <span className={styles.treeTag}>{COL.nestedChild}</span>
      </button>
      {treeToggle && (
        <button
          type="button"
          className={styles.treeToggle}
          aria-expanded={treeToggle.expanded}
          aria-label={COL.toggleNested(title, treeToggle.count, treeToggle.expanded)}
          title={COL.toggleNested(title, treeToggle.count, treeToggle.expanded)}
          data-live={treeToggle.live || undefined}
          data-waiting={treeToggle.waiting || undefined}
          onClick={treeToggle.toggle}
        >
          <Icon name={treeToggle.expanded ? 'chevDown' : 'chevRight'} size="sm" />
          <span>{treeToggle.count}</span>
        </button>
      )}
    </div>
  );
}

export function NestedKnowledgeRow({
  item,
  active,
  open,
}: {
  item: NestedKnowledgeItem;
  active: boolean;
  open: () => void;
}) {
  const tone = knowledgeTone(item);
  return (
    <div className={styles.treeItem} data-active={active || undefined}>
      <button type="button" className={styles.treeRow} title={item.title} onClick={open}>
        <span className={styles.treeIcon} data-tone={tone} aria-hidden="true">
          <Icon name="book" size="sm" />
        </span>
        <span className="ellipsis">{item.title}</span>
        <span className={styles.treeTag} data-kind="knowledge">
          {COL.nestedKnowledge}
        </span>
      </button>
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
