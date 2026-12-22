import { ACTIVE_ATTEMPT_STATUSES, TaskStatus } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { COLLABORATION_COPY } from '../../copy/collaboration.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { TABS_COPY as C } from '../../copy/workspace-tabs.ts';
import { previewSessionsQuery } from '../preview/preview.queries.ts';
import { BrowserTestPane, FramesViewer } from '../preview/preview-pane.tsx';
import { taskQuery } from '../tasks/tasks.queries.ts';
import { collaborationsQuery } from './collaboration.queries.ts';
import styles from './collaboration-task.module.css';
import { openWorkspaceTab, type WorkspaceTab } from './workspace-state.ts';

type AttemptTab = Extract<WorkspaceTab, { taskId: string }>;

export function AttemptView({ conversationId, tab }: { conversationId: string; tab: AttemptTab }) {
  const task = useQuery(taskQuery(tab.taskId));
  const sessions = useQuery(previewSessionsQuery(tab.taskId));
  if (task.isError || sessions.isError) return <ErrorState error={task.error ?? sessions.error} />;
  if (task.isPending || sessions.isPending) return <p className="hint">{COMMON_COPY.loading}</p>;
  const attempt = sessions.data.attempts.find((a) => a.attemptId === tab.id);
  if (!attempt) return <p role="status">{C.attemptMissing}</p>;
  if (tab.kind === 'test') return <BrowserTestPane task={task.data} active attemptId={tab.id} />;
  return (
    <FramesViewer
      attemptId={tab.id}
      position={{ value: tab.frame ?? null, pick: (frame) => openWorkspaceTab(conversationId, { ...tab, frame }) }}
    />
  );
}

export function AttemptLinks({
  id,
  taskId,
  title,
  activeOnly = false,
  testOnly = false,
}: {
  id: string;
  taskId: string;
  title: string;
  activeOnly?: boolean;
  testOnly?: boolean;
}) {
  const query = useQuery(previewSessionsQuery(taskId));
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  if (testOnly && query.isPending) return <span className="hint">{COMMON_COPY.loading}</span>;
  const sessions = query.data;
  if (testOnly && !sessions?.attempts.length) return <span className="hint">{C.attemptMissing}</span>;
  if (!sessions) return null;
  const items = sessions.attempts.flatMap((attempt, index) => {
    const live = sessions.testTab?.attemptId === attempt.attemptId;
    const kind: 'test' | 'replay' = live || attempt.actions !== undefined ? 'test' : 'replay';
    if (!live && !attempt.actions && !attempt.frames) return [];
    if (activeOnly && !ACTIVE_ATTEMPT_STATUSES.includes(attempt.status)) return [];
    return [{ attempt, index, live, kind }];
  });
  if (items.length === 0) return null;
  const renderButton = ({ attempt, index, live, kind }: (typeof items)[number]) => (
    <Button
      key={attempt.attemptId}
      size="sm"
      icon="browser"
      onClick={() => openWorkspaceTab(id, { kind, taskId, id: attempt.attemptId })}
    >
      {activeOnly ? C.checking(title) : C.attempt(index + 1)} · {live ? C.live : C[kind]}
    </Button>
  );
  if (activeOnly || items.length === 1) return items.map(renderButton);
  return (
    <details className={styles.attemptGroup}>
      <summary className={styles.attemptSummary}>
        <Icon name="browser" size="sm" />
        <span>{COLLABORATION_COPY.replayGroup(items.length)}</span>
        <span className={styles.attemptSummaryChev} aria-hidden="true">
          <Icon name="chevRight" size="sm" />
        </span>
      </summary>
      <div className={styles.attemptList}>{items.map(renderButton)}</div>
    </details>
  );
}

/** 只订阅当前会话发起的运行中任务，真实页签与逐动作回放使用不同标签。 */
export function BrowserActivity({ id }: { id: string }) {
  const links = useQuery(collaborationsQuery(id));
  const active = links.data?.items.filter(
    (t) => t.kind === 'task' && (t.status === TaskStatus.Running || t.status === TaskStatus.Paused),
  );
  if (!active?.length) return null;
  return (
    <div className="row">
      {active.map((t) => (
        <AttemptLinks key={t.id} id={id} taskId={t.id} title={t.title} activeOnly />
      ))}
    </div>
  );
}
