import { InboxKind, type TaskDetailDTO, TaskStatus, WorkflowDeliverable, WorktreeStatus } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useLayoutEffect, useRef, useState } from 'react';
import { ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { DiffDialog } from '../../components/diff/diff-dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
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
import { followAssistant } from './handoff.ts';
import { ResultDetails } from './result-details.tsx';
import type { WorkspaceTab } from './workspace-state.ts';

type Props = { conversationId: string; tab: Extract<WorkspaceTab, { kind: 'task' }> };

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
  return (
    <>
      <div className="row wrap">
        <strong className="grow">{task.title}</strong>
        <TaskBadge
          group={task.displayGroup}
          archived={task.archivedAt !== null}
          label={task.status === TaskStatus.Draft ? C.draft : undefined}
        />
      </div>
      <span className="hint">{TASK_COPY.meta(task.key, task.project.name, task.workflow.name)}</span>
      {(task.progress ?? task.currentStep) && <span>{task.progress ?? task.currentStep}</span>}
      <div className="row wrap">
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
        <CollaborationOrigin kind="task" id={task.id} conversationId={conversationId} />
      </div>
      {pending.map((item) => (
        <div key={item.id} tabIndex={-1} ref={item === target ? focus : null}>
          <InboxCard item={item} showTask={false} />
        </div>
      ))}
      {task.status === TaskStatus.PlanReview && <PlanReview task={task} compact />}
      {task.status === TaskStatus.Failed && <FailurePanel task={task} onOpenStep={open} />}
      <div className="row wrap">
        <TaskRunActions task={task} />
        <AttemptLinks id={conversationId} taskId={task.id} title={task.title} />
      </div>
      {task.result &&
        (standard ? (
          <TaskResult task={task} embedded />
        ) : (
          <section aria-label={C.result}>
            <h3 className="sec-t">{C.result}</h3>
            <Markdown source={task.result.summary} />
          </section>
        ))}
      <ResultDetails label={M.taskDetails}>
        <span className="hint">
          {C.reference} · <code>{task.git.baseCommit ?? task.git.baseBranch}</code>
        </span>
        {working && (
          <Button icon="layers" size="sm" onClick={() => showDiff(true)}>
            {C.viewChanges}
          </Button>
        )}
        {task.nodes.map((n) => (
          <button className="row" type="button" key={n.id} onClick={() => open(n.id)}>
            <span className="grow">{n.title}</span>
            <small>{NODE_STATUS_LABEL[n.status]}</small>
          </button>
        ))}
      </ResultDetails>
      <ResultDetails label={C.requirement}>
        <Markdown source={task.requirement} />
        {task.skills && <UsedSkills label={SKILLS_COPY.available} skills={task.skills} />}
        {task.attachments.length > 0 && <SentAttachments attachments={task.attachments} />}
      </ResultDetails>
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
    </>
  );
}
