import { useQuery } from '@tanstack/react-query';
import { getRouteApi, Link } from '@tanstack/react-router';
import { useEffect } from 'react';
import { ROUTE_IDS, ROUTES } from '../../app/routes.ts';
import { ErrorState } from '../../components/error-state.tsx';
import { Panel } from '../../components/panel.tsx';
import { Tabs } from '../../components/tabs.tsx';
import { COLLABORATION_COPY } from '../../copy/collaboration.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { NODE_PAGE_COPY as C, NODE_COPY, TASK_COPY } from '../../copy/tasks.ts';
import { useUiStore } from '../../state/ui.store.ts';
import { CollaborationOrigin, TaskOrigin } from '../assistant/collaboration-origin.tsx';
import { NodeSourceQuestion } from '../assistant/node-source-question.tsx';
import { rememberOpenStep, taskSteps } from '../assistant/work-position.ts';
import { AttemptView } from '../attempts/attempt-view.tsx';
import { InboxCard } from '../inbox/inbox-card.tsx';
import { ClampedText } from '../stream/clamped-text.tsx';
import { hasNodeActions, NodeActions } from '../task-detail/node-actions.tsx';
import { Changes, NodeTab, NodeTabs, Output } from '../task-detail/node-drawer.tsx';
import { NodeBadge } from '../tasks/task-badge.tsx';
import { nodeQuery, taskQuery } from '../tasks/tasks.queries.ts';
import styles from './node-page.module.css';

const route = getRouteApi(ROUTE_IDS.node);

/** `?attempt=` opens that attempt's stream and brings it into view. */
function useOpenAttempt(attemptId: string | undefined) {
  const setStreamOpen = useUiStore((s) => s.setStreamOpen);
  useEffect(() => {
    if (attemptId === undefined) return;
    setStreamOpen(attemptId, true);
    document.getElementById(attemptAnchor(attemptId))?.scrollIntoView({ block: 'start' });
  }, [attemptId, setStreamOpen]);
}
const attemptAnchor = (id: string) => `attempt-${id}`;
/** Long instructions fold to this many lines (25 §4.4). */
const INSTRUCTION_LINES = 9;

/**
 * 默认显示步骤摘要。按尝试打开深链接时定位到该次执行及其用量和工具细节。
 */
export function NodePage() {
  const { taskId, nodeId } = route.useParams();
  const { attempt: attemptId, question, details } = route.useSearch();
  const navigate = route.useNavigate();
  const expanded = details ?? attemptId !== undefined;
  const task = useQuery(taskQuery(taskId));
  const node = useQuery(nodeQuery(taskId, nodeId));
  useEffect(() => {
    if (node.data?.id === nodeId) taskSteps.set(taskId, { node: nodeId });
  }, [taskId, nodeId, node.data]);
  useOpenAttempt(node.data === undefined || !expanded ? undefined : attemptId);
  if (task.isPending || node.isPending) return <p className="hint">{COMMON_COPY.loading}</p>;
  if (task.isError) return <ErrorState error={task.error} onRetry={() => void task.refetch()} />;
  if (node.isError && !task.data.nodes.some((n) => n.id === nodeId))
    return (
      <div className="page">
        <p role="alert">{COLLABORATION_COPY.missingStep}</p>
        <CollaborationOrigin kind="task" id={taskId} />
      </div>
    );
  if (node.isError) return <ErrorState error={node.error} onRetry={() => void node.refetch()} />;
  const n = node.data;
  const summary = task.data.nodes.find((s) => s.id === n.id);

  // Every attempt in order, each in its own stream; ended ones start folded (25 §3).
  const process = (
    <div className={styles.process}>
      {n.attempts.length === 0 && <p className="hint">{NODE_COPY.noAttempt}</p>}
      {n.attempts.map((a) => (
        <div key={a.id} id={attemptAnchor(a.id)}>
          <AttemptView attemptId={a.id} />
        </div>
      ))}
    </div>
  );

  const header = (
    <header className={styles.header}>
      <Link to={ROUTES.task} params={{ taskId }} search={{ node: nodeId }} className="crumbs">
        {C.back(task.data.key, task.data.title)}
      </Link>
      <div className="row">
        <h1 className="title grow">{n.title}</h1>
        <NodeBadge status={n.status} />
        <TaskOrigin task={task.data} />
        <button
          type="button"
          className="btn sm"
          aria-expanded={expanded}
          onClick={() => void navigate({ search: (prev) => ({ ...prev, details: !expanded }), replace: true })}
        >
          {expanded ? TASK_COPY.hideDetails : TASK_COPY.showDetails}
        </button>
      </div>
      {expanded ? (
        <span className="hint">
          {n.roleName} · {TASK_COPY.attempts(n.attemptCount)} · <span className="mono">{n.key}</span>
        </span>
      ) : (
        <span className="hint">{n.roleName}</span>
      )}
      {summary !== undefined && hasNodeActions(task.data, summary) && <NodeActions task={task.data} node={summary} />}
      {question ? (
        <NodeSourceQuestion source={{ kind: 'question', id: taskId, nodeId, questionId: question }} />
      ) : (
        task.data.openInbox
          .filter((i) => i.nodeId === nodeId && i.kind === 'question')
          .map((i) => <InboxCard key={i.id} item={i} showTask={false} />)
      )}
    </header>
  );
  if (!expanded)
    return (
      <div className="page" data-testid="node-page">
        {header}
        <NodeTabs node={n} tab={attemptId === undefined ? undefined : NodeTab.Process} attemptId={attemptId} />
      </div>
    );

  return (
    <div className="page wide" data-testid="node-page">
      {header}
      <div className={styles.layout}>
        <Tabs
          onValueChange={(value) => rememberOpenStep(taskId, nodeId, value)}
          items={[
            { value: NodeTab.Process, label: NODE_COPY.process, content: process },
            { value: NodeTab.Output, label: NODE_COPY.output, content: <Output node={n} /> },
            { value: NodeTab.Changes, label: NODE_COPY.changes, content: <Changes node={n} /> },
          ]}
        />
        <aside className="col">
          <Panel title={C.instructions}>
            <ClampedText text={n.instructions} lines={INSTRUCTION_LINES} className={styles.instructions} />
          </Panel>
        </aside>
      </div>
    </div>
  );
}
