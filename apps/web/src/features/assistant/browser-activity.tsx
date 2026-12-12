import { ACTIVE_ATTEMPT_STATUSES, TaskStatus } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { COMMON_COPY } from '../../copy/common.ts';
import { TABS_COPY as C } from '../../copy/workspace-tabs.ts';
import { previewSessionsQuery } from '../preview/preview.queries.ts';
import { BrowserTestPane, FramesViewer } from '../preview/preview-pane.tsx';
import { taskQuery } from '../tasks/tasks.queries.ts';
import { transfersQuery } from './task-transfer.queries.ts';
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
  return sessions?.attempts.map((attempt, index) => {
    const live = sessions.testTab?.attemptId === attempt.attemptId;
    const kind = live || attempt.actions !== undefined ? 'test' : 'replay';
    if (!live && !attempt.actions && !attempt.frames) return null;
    if (activeOnly && !ACTIVE_ATTEMPT_STATUSES.includes(attempt.status)) return null;
    return (
      <Button
        key={attempt.attemptId}
        size="sm"
        icon="browser"
        onClick={() => openWorkspaceTab(id, { kind, taskId, id: attempt.attemptId })}
      >
        {activeOnly ? C.checking(title) : C.attempt(index + 1)} · {live ? C.live : C[kind]}
      </Button>
    );
  });
}

/** 只订阅当前会话交出的运行中任务，真实页签与逐动作回放使用不同标签。 */
export function BrowserActivity({ id }: { id: string }) {
  const links = useQuery(transfersQuery);
  const active = links.data?.filter(
    (t) =>
      t.conversationId === id && t.available && (t.status === TaskStatus.Running || t.status === TaskStatus.Paused),
  );
  if (!active?.length) return null;
  return (
    <div className="row">
      {active.map((t) => (
        <AttemptLinks key={t.taskId} id={id} taskId={t.taskId} title={t.title} activeOnly />
      ))}
    </div>
  );
}
