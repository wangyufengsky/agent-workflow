import {
  InboxKind,
  NodeStatus,
  type NodeSummaryDTO,
  type TaskDetailDTO,
  TaskStatus,
  WorkflowDeliverable,
  WorktreeStatus,
} from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useLayoutEffect, useRef, useState } from 'react';
import { ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { DiffDialog } from '../../components/diff/diff-dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { Markdown } from '../../components/markdown.tsx';
import { COLLABORATION_COPY as C } from '../../copy/collaboration.ts';
import { MATERIALS_COPY as M } from '../../copy/collaboration-materials.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { SKILLS_COPY } from '../../copy/skills.ts';
import { NODE_STATUS_LABEL, TASK_COPY } from '../../copy/tasks.ts';
import { SentAttachments } from '../attachments/sent-attachments.tsx';
import { InboxCard } from '../inbox/inbox-card.tsx';
import { UsedSkills } from '../skills/used-skills.tsx';
import { FailurePanel } from '../task-detail/failure-panel.tsx';
import { NodeDrawer, NodeTab } from '../task-detail/node-drawer.tsx';
import { PlanReview } from '../task-detail/plan-review.tsx';
import { TaskResult } from '../task-detail/result-card.tsx';
import { TaskRunActions } from '../task-detail/task-header.tsx';
import { TaskBadge } from '../tasks/task-badge.tsx';
import { taskDiffFileQuery, taskDiffQuery, taskQuery } from '../tasks/tasks.queries.ts';
import { AttemptLinks } from './browser-activity.tsx';
import { CollaborationOrigin } from './collaboration-origin.tsx';
import styles from './collaboration-task.module.css';
import { followAssistant } from './handoff.ts';
import { ResultDetails } from './result-details.tsx';
import type { WorkspaceTab } from './workspace-state.ts';

type Props = { conversationId: string; tab: Extract<WorkspaceTab, { kind: 'task' }> };
type NodeVisualState = 'done' | 'skipped' | 'running' | 'waiting' | 'failed' | 'idle';

const FINISHED_STATUSES: readonly NodeStatus[] = [NodeStatus.Done, NodeStatus.Skipped];
const ACTIVE_TASK_STATUSES: readonly TaskStatus[] = [TaskStatus.Preparing, TaskStatus.Planning, TaskStatus.Running];

function nodeVisualState(status: NodeStatus): NodeVisualState {
  switch (status) {
    case NodeStatus.Done:
      return 'done';
    case NodeStatus.Skipped:
      return 'skipped';
    case NodeStatus.Running:
      return 'running';
    case NodeStatus.WaitingInput:
    case NodeStatus.Verifying:
    case NodeStatus.AwaitingAcceptance:
      return 'waiting';
    case NodeStatus.Failed:
      return 'failed';
    case NodeStatus.Pending:
    case NodeStatus.Ready:
    case NodeStatus.Cancelled:
      return 'idle';
  }
}

function NodeMarker({ state }: { state: NodeVisualState }) {
  return (
    <span className={styles.nodeDot} data-state={state} aria-hidden="true">
      {state === 'done' || state === 'skipped' ? (
        <Icon name="check" size="sm" />
      ) : state === 'failed' ? (
        <Icon name="x" size="sm" />
      ) : state === 'running' || state === 'waiting' ? (
        <span className={styles.innerDot} />
      ) : null}
    </span>
  );
}

function StepsTimeline({ nodes, onOpen }: { nodes: readonly NodeSummaryDTO[]; onOpen: (id: string) => void }) {
  const doneCount = nodes.filter((node) => FINISHED_STATUSES.includes(node.status)).length;
  const percent = nodes.length > 0 ? Math.round((doneCount / nodes.length) * 100) : 0;
  return (
    <section className={styles.stepsCard} aria-label={C.steps}>
      <div className={styles.cardHead}>
        <h3 className={styles.cardTitle}>{C.steps}</h3>
        <div className={styles.bar} aria-hidden="true">
          <span className={styles.barFill} style={{ width: `${percent}%` }} />
        </div>
        <span className={styles.stepsCount}>{TASK_COPY.stepsDone(doneCount, nodes.length)}</span>
      </div>
      <ol className={styles.timeline}>
        {nodes.map((node) => {
          const state = nodeVisualState(node.status);
          return (
            <li className={styles.stepItem} key={node.id}>
              <button className={styles.stepBtn} data-state={state} type="button" onClick={() => onOpen(node.id)}>
                <NodeMarker state={state} />
                <span className={styles.stepBody}>
                  <span className={styles.stepTitle}>{node.title}</span>
                  <span className={styles.stepMeta}>
                    {node.roleName} · {NODE_STATUS_LABEL[node.status]}
                  </span>
                </span>
                <span className={styles.stepChevron} aria-hidden="true">
                  <Icon name="chevRight" size="sm" />
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

export function TaskDetail({ conversationId, tab }: Props) {
  const query = useQuery(taskQuery(tab.id));
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  if (query.isPending) return <p className="hint">{COMMON_COPY.loading}</p>;
  return <Details conversationId={conversationId} tab={tab} task={query.data} />;
}

function Details({ conversationId, tab, task }: Props & { task: TaskDetailDTO }) {
  const navigate = useNavigate();
  const [node, select] = useState<{ id: string; tab: NodeTab }>();
  const [diff, showDiff] = useState(false);
  const open = (id: string, tab: NodeTab = NodeTab.Process) => select({ id, tab });
  const pending = task.openInbox
    .filter((i) => i.kind !== InboxKind.Failure && i.kind !== InboxKind.Plan)
    .sort((a, b) => Number(b.id === tab.inboxId) - Number(a.id === tab.inboxId));
  const focus = useRef<HTMLDivElement>(null);
  const target = pending.find((item) => item.id === tab.inboxId);
  useLayoutEffect(() => {
    if (!target) return;
    focus.current?.scrollIntoView({ block: 'nearest' });
    focus.current?.focus({ preventScroll: true });
  }, [target]);
  const standard = !task.artifact && !task.frontend && !task.codeReview && !task.functionalTest;
  const working =
    task.git.worktreeStatus === WorktreeStatus.Ready && task.workflow.deliverable === WorkflowDeliverable.CodeChanges;
  const doing = task.progress ?? task.currentStep;
  const active = ACTIVE_TASK_STATUSES.includes(task.status);
  const baseRef = task.git.baseCommit ?? task.git.baseBranch;
  const shortRef = task.git.baseCommit ? task.git.baseCommit.slice(0, 7) : task.git.baseBranch;
  return (
    <div className={styles.stack}>
      <section className={styles.hero} aria-label={task.title}>
        <div className={styles.heroHead}>
          <h2 className={styles.title}>{task.title}</h2>
          <TaskBadge
            group={task.displayGroup}
            archived={task.archivedAt !== null}
            label={task.status === TaskStatus.Draft ? C.draft : undefined}
          />
        </div>
        <div className={styles.meta}>
          <code className={styles.key}>{task.key}</code>
          <span className={styles.sep} aria-hidden="true">
            ·
          </span>
          <span>{task.project.name}</span>
          <span className={styles.sep} aria-hidden="true">
            ·
          </span>
          <span>{task.workflow.name}</span>
          <span className={styles.sep} aria-hidden="true">
            ·
          </span>
          <code className={styles.ref} title={baseRef}>
            {shortRef}
          </code>
        </div>
        {doing && (
          <div className={styles.progressNote} data-active={active}>
            <span className={styles.progressDot} aria-hidden="true" />
            <span className={styles.progressText}>{doing}</span>
          </div>
        )}
        <div className={styles.actions}>
          <Link
            className="btn sm"
            to={ROUTES.task}
            params={{ taskId: task.id }}
            onClick={(event) => {
              if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              event.preventDefault();
              followAssistant(() => navigate({ to: ROUTES.task, params: { taskId: task.id } }));
            }}
          >
            {C.fullTask}
          </Link>
          {working && (
            <Button icon="layers" size="sm" onClick={() => showDiff(true)}>
              {C.viewChanges}
            </Button>
          )}
          <CollaborationOrigin kind="task" id={task.id} conversationId={conversationId} />
          <TaskRunActions task={task} />
        </div>
      </section>
      {pending.map((item) => (
        <div className={styles.focusItem} key={item.id} tabIndex={-1} ref={item === target ? focus : null}>
          <InboxCard item={item} showTask={false} />
        </div>
      ))}
      {task.status === TaskStatus.PlanReview && <PlanReview task={task} compact />}
      {task.status === TaskStatus.Failed && <FailurePanel task={task} onOpenStep={open} />}
      {task.nodes.length > 0 && <StepsTimeline nodes={task.nodes} onOpen={open} />}
      <AttemptLinks id={conversationId} taskId={task.id} title={task.title} />
      {task.result &&
        (standard ? (
          <TaskResult task={task} embedded />
        ) : (
          <section className={styles.resultCard} aria-label={C.result}>
            <div className={styles.cardHead}>
              <h3 className={styles.cardTitle}>{C.result}</h3>
            </div>
            <div className={styles.resultBody}>
              <Markdown source={task.result.summary} />
            </div>
          </section>
        ))}
      <div className={styles.detailsGroup}>
        <ResultDetails label={C.requirement}>
          <Markdown source={task.requirement} />
          {task.skills && <UsedSkills label={SKILLS_COPY.available} skills={task.skills} />}
          {task.attachments.length > 0 && <SentAttachments attachments={task.attachments} />}
        </ResultDetails>
        <ResultDetails label={M.taskDetails}>
          <span className="hint">
            {C.reference} · <code>{baseRef}</code>
          </span>
          {working && (
            <Button icon="layers" size="sm" onClick={() => showDiff(true)}>
              {C.viewChanges}
            </Button>
          )}
        </ResultDetails>
      </div>
      {node && <NodeDrawer taskId={task.id} nodeId={node.id} tab={node.tab} onClose={() => select(undefined)} />}
      {working && diff && (
        <DiffDialog
          open
          onOpenChange={showDiff}
          title={C.viewChanges}
          query={taskDiffQuery(task.id)}
          fileQuery={taskDiffFileQuery(task.id)}
          path={undefined}
        />
      )}
    </div>
  );
}
