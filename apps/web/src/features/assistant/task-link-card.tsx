import { NodeStatus, STATUS_TONE, TaskStatus } from '@aw/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import type { MouseEvent, ReactNode } from 'react';
import { ROUTES } from '../../app/routes.ts';
import { Icon } from '../../components/icon.tsx';
import { COLLABORATION_COPY } from '../../copy/collaboration.ts';
import { TASK_COPY } from '../../copy/tasks.ts';
import { TaskBadge } from '../tasks/task-badge.tsx';
import { taskQuery } from '../tasks/tasks.queries.ts';
import { allCollaborationsQuery } from './collaboration.queries.ts';
import { useMessageLinks } from './conversation-links.tsx';
import { followAssistant } from './handoff.ts';
import styles from './task-link-card.module.css';
import { useOpenWork } from './work-navigation.ts';
import { openWorkspaceTab } from './workspace-state.ts';

const FINISHED_STEP: readonly NodeStatus[] = [NodeStatus.Done, NodeStatus.Skipped];

/**
 * Renders a `/tasks/:taskId` link inside an assistant message as a compact task card.
 * Uses only phrasing elements (`<a>` and `<span>`) so it stays valid inside `<p>` and `<li>`.
 */
export function TaskLinkCard({ href, taskId, children }: { href: string; taskId: string; children: ReactNode }) {
  const navigate = useNavigate();
  const client = useQueryClient();
  const open = useOpenWork();
  const { id: conversationId } = useMessageLinks();
  const query = useQuery({ ...taskQuery(taskId), retry: false });

  const task = query.data;
  const rawText = typeof children === 'string' ? children.trim() : undefined;
  const isPathLabel = rawText === href || rawText === `/tasks/${taskId}`;
  const customLabel = isPathLabel ? undefined : children;

  function handleClick(event: MouseEvent<HTMLAnchorElement>) {
    // Keep modifier and middle clicks working as normal navigation to the full task page.
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    // 本讨论的任务卡和树共用标题跳转。指向独立任务的旧链接保留原有行为。
    const related = client
      .getQueryData(allCollaborationsQuery.queryKey)
      ?.items.find((item) => item.kind === 'task' && item.id === taskId && item.conversationId === conversationId);
    if (related) return open(related);
    if (conversationId && window.location.pathname === ROUTES.home) {
      openWorkspaceTab(conversationId, { kind: 'task', id: taskId, title: task?.title });
      return;
    }
    followAssistant(() => navigate({ href }));
  }

  if (query.isPending) {
    return (
      <a href={href} className={`${styles.card} ${styles.loading}`} aria-busy="true" onClick={handleClick}>
        <span className={styles.skeletonDot} aria-hidden="true" />
        <span className={styles.skeletonBar} aria-hidden="true" />
        <span className={styles.loadingText}>{children}</span>
      </a>
    );
  }

  if (query.isError || !task) {
    return (
      <a href={href} onClick={handleClick}>
        {children}
      </a>
    );
  }

  const total = task.nodes.length;
  const done = task.nodes.filter((node) => FINISHED_STEP.includes(node.status)).length;
  const percent = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
  const tone = STATUS_TONE.taskDisplay[task.displayGroup];
  const ariaLabel =
    typeof rawText === 'string' && !isPathLabel && rawText.length > 0
      ? `${rawText} · ${task.key} · ${task.title}`
      : `${task.key} · ${task.title}`;

  return (
    <a href={href} className={styles.card} aria-label={ariaLabel} onClick={handleClick}>
      <span className={styles.head}>
        <span className={styles.badgeWrap}>
          <TaskBadge
            group={task.displayGroup}
            archived={task.archivedAt !== null}
            label={task.status === TaskStatus.Draft ? COLLABORATION_COPY.draft : undefined}
          />
        </span>
        <span className={styles.key}>{task.key}</span>
        <span className={styles.meta}>
          {task.project.name} · {task.workflow.name}
        </span>
      </span>
      {customLabel !== undefined && <span className={styles.customLabel}>{customLabel}</span>}
      <span className={styles.titleRow}>
        <span className={styles.title}>{task.title}</span>
        <span className={styles.arrow} aria-hidden="true">
          <Icon name="chevRight" size="sm" />
        </span>
      </span>
      {total > 0 && (
        <span className={styles.progress}>
          <span
            className={styles.bar}
            role="progressbar"
            aria-label={task.title}
            aria-valuenow={done}
            aria-valuemin={0}
            aria-valuemax={total}
            aria-valuetext={TASK_COPY.stepsDone(done, total)}
          >
            <span className={styles.barFill} data-tone={tone} style={{ width: `${percent}%` }} />
          </span>
          <span className={styles.progressText}>{TASK_COPY.stepsDone(done, total)}</span>
        </span>
      )}
    </a>
  );
}
