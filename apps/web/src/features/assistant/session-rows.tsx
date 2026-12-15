import { type AssistantConversationDTO, AssistantTurnStatus, type ProjectDTO, SessionWaitMode } from '@aw/shared';
import { Link } from '@tanstack/react-router';
import { useId, useRef } from 'react';
import { ROUTES } from '../../app/routes.ts';
import { Icon, type IconName } from '../../components/icon.tsx';
import { IconButton } from '../../components/icon-button.tsx';
import { EXCHANGE_COPY as X } from '../../copy/continuity.ts';
import { DEVELOPMENT_COPY as D } from '../../copy/development.ts';
import { SESSION_COPY as S } from '../../copy/sessions.ts';
import { WORKBENCH_COPY as C } from '../../copy/workbench.ts';
import { ACTIVITY_COPY as W } from '../../copy/workspace-activity.ts';
import { titleOf } from './conversation-menu.tsx';
import { waitingFor } from './reading-position.ts';
import { useSessionActions } from './session-actions.tsx';
import styles from './session-rail.module.css';
import { WorkspaceOverview, waitingToWrite } from './workspace-activity.tsx';

function status(c: AssistantConversationDTO): [IconName, string] | null {
  const a = c.activity;
  if (waitingFor(c)) return ['alert', C.waiting];
  if (waitingToWrite(c)) return ['alert', W.waiting];
  if (a?.needsAttention) return ['alert', X.attention];
  if (a?.uncertain) return ['alert', X.unknown];
  const state = c.usage.latest?.status;
  if (
    !c.busy &&
    (state === AssistantTurnStatus.Failed ||
      state === AssistantTurnStatus.TimedOut ||
      state === AssistantTurnStatus.Interrupted)
  )
    return ['alert', C.failed];
  if (c.automationPaused) return ['pause', X.paused];
  if (c.queuePosition !== null) return ['list', C.queued];
  if (c.writeOwnerId) return ['play', W.writing];
  if (c.busy) return ['play', C.running];
  if (a?.queued) return ['list', C.queued];
  if (a?.waiting === SessionWaitMode.Time) return ['clock', X.timed(X.timer, a.deadlineAt)];
  if (a?.waiting) return ['message', X.timed(a.waiting === SessionWaitMode.All ? X.waitAll : X.waitAny, a.deadlineAt)];
  if (a?.nextAt) return ['clock', X.timed(X.scheduled, a.nextAt)];
  if (a?.rulePaused) return ['pause', X.pausedRule];
  return null;
}

export function SessionRow({
  c,
  selected,
  owner,
  visit,
}: {
  c: AssistantConversationDTO;
  selected: boolean;
  owner?: string | undefined;
  visit: () => void;
}) {
  const id = useId();
  const menu = useRef<HTMLDivElement>(null);
  const { items, dialogs } = useSessionActions(c);
  const label = status(c);
  return (
    <div className={styles.item} data-active={selected || undefined}>
      <button
        type="button"
        className={styles.select}
        title={[
          titleOf(c),
          label?.[1],
          owner,
          c.workspace?.branch && D.original(c.workspace.branch),
          c.workspace?.directory,
          c.usage.latest?.model,
        ]
          .filter(Boolean)
          .join('\n')}
        aria-description={label?.[1]}
        aria-current={selected ? 'page' : undefined}
        onClick={visit}
      >
        <span className="ellipsis">{titleOf(c)}</span>
        {owner && <small className="ellipsis">{owner}</small>}
        {label && (
          <small>
            <Icon name={label[0]} size="sm" />
          </small>
        )}
      </button>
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
      {dialogs}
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
