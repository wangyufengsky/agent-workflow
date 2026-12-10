import {
  AttachmentSource,
  isTerminalState,
  NodeStatus,
  PermissionMode,
  type TaskDetailDTO,
  TaskStatus,
  taskMachine,
} from '@aw/shared';
import { Link, useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { Elapsed } from '../../components/elapsed.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Markdown } from '../../components/markdown.tsx';
import { toast } from '../../components/toast.tsx';
import { ARTIFACT_COPY } from '../../copy/artifacts.ts';
import { formatDateTime } from '../../copy/common.ts';
import { KNOWLEDGE_COPY } from '../../copy/knowledge.ts';
import { SKILLS_COPY } from '../../copy/skills.ts';
import { TASK_CODE_REVIEW_COPY } from '../../copy/task-code-review.ts';
import { TASK_COPY as C, COMPARISON_COPY } from '../../copy/tasks.ts';
import { useAsk } from '../assistant/use-ask.ts';
import { SentAttachments } from '../attachments/sent-attachments.tsx';
import { PermissionPicker } from '../permissions/permission-picker.tsx';
import { UsedSkills } from '../skills/used-skills.tsx';
import { TaskBadge } from '../tasks/task-badge.tsx';
import {
  useArchiveTask,
  useCancelTask,
  useDeleteTask,
  usePauseTask,
  useResumeTask,
  useStartTask,
  useTaskPermission,
  useUnarchiveTask,
} from '../tasks/tasks.queries.ts';
import styles from './task-page.module.css';

/** The task is working on its own: the header says how far it got and for how long (D118). */
const WORKING: readonly TaskStatus[] = [TaskStatus.Preparing, TaskStatus.Planning, TaskStatus.Running];
const FINISHED_STEP: readonly NodeStatus[] = [NodeStatus.Done, NodeStatus.Skipped];

type Props = {
  task: TaskDetailDTO;
  /** Pause and other pro actions are shown. */
  pro: boolean;
  /** Simple mode: whether「显示详细信息」is on; undefined in pro mode, where there is no toggle. */
  details: boolean | undefined;
  onDetailsChange: (on: boolean) => void;
};

export function TaskHeader({ task, pro, details, onDetailsChange }: Props) {
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const navigate = useNavigate();
  const summarize = useAsk();
  const cancel = useCancelTask();
  const archive = useArchiveTask();
  const unarchive = useUnarchiveTask();
  const remove = useDeleteTask(() => {
    setDeleting(false);
    toast(C.deleted);
    void navigate({ to: ROUTES.tasks });
  });
  const finished = isTerminalState(taskMachine, task.status);
  const pause = usePauseTask();
  const resume = useResumeTask();
  const start = useStartTask();
  const permission = useTaskPermission();
  const doing = task.progress ?? task.currentStep;
  const reviewLabel =
    task.codeReview !== undefined
      ? TASK_CODE_REVIEW_COPY.awaitingReport
      : task.artifact?.versions.at(-1)?.repository === undefined
        ? undefined
        : ARTIFACT_COPY.awaitingDocument;
  return (
    <header className={styles.header}>
      <Link to={ROUTES.tasks} className="crumbs">
        {C.back}
      </Link>
      <div className={styles.titleRow}>
        <h1 className="title grow">{task.title}</h1>
        <TaskBadge
          group={task.displayGroup}
          archived={task.archivedAt !== null}
          label={task.status === TaskStatus.Review ? reviewLabel : undefined}
        />
        <PermissionPicker
          scope="task"
          disabled={finished || permission.isPending}
          value={task.permissionMode ?? PermissionMode.Ask}
          onChange={(permissionMode) => permission.mutate({ id: task.id, permissionMode })}
        />
        {permission.isError && <ErrorState error={permission.error} />}
        {details !== undefined && (
          <Button variant="ghost" size="sm" icon="layers" onClick={() => onDetailsChange(!details)}>
            {details ? C.hideDetails : C.showDetails}
          </Button>
        )}
        {task.status === TaskStatus.Draft && (
          <Button variant="primary" icon="play" pending={start.isPending} onClick={() => start.mutate(task.id)}>
            {C.startDraft}
          </Button>
        )}
        {pro && task.status === TaskStatus.Running && (
          <Button icon="pause" pending={pause.isPending} onClick={() => pause.mutate(task.id)}>
            {C.pause}
          </Button>
        )}
        {task.status === TaskStatus.Paused && (
          <Button
            variant="primary"
            icon="play"
            pending={resume.isPending}
            onClick={() => resume.mutate(task.id, { onSuccess: () => toast(C.resumed) })}
          >
            {C.resume}
          </Button>
        )}
        {!finished && (
          <Button variant="ghost" icon="x" onClick={() => setConfirming(true)}>
            {C.cancel}
          </Button>
        )}
        {finished && task.archivedAt === null && (
          <Button
            variant="ghost"
            icon="archive"
            pending={archive.isPending}
            onClick={() => archive.mutate(task.id, { onSuccess: () => toast(C.archived) })}
          >
            {C.archive}
          </Button>
        )}
        {task.archivedAt !== null && (
          <Button
            variant="ghost"
            icon="undo"
            pending={unarchive.isPending}
            onClick={() => unarchive.mutate(task.id, { onSuccess: () => toast(C.unarchived) })}
          >
            {C.unarchive}
          </Button>
        )}
        {finished && (
          <Button variant="ghost" icon="trash" onClick={() => setDeleting(true)}>
            {C.delete}
          </Button>
        )}
      </div>
      <span className="hint">
        {C.meta(task.key, task.project.name, task.workflow.name)}
        {task.archivedAt !== null && ` · ${C.archivedOn(formatDateTime(task.archivedAt))}`}
      </span>
      {task.comparison !== undefined && (
        <div className="col">
          <span className="hint">
            {COMPARISON_COPY.newSystem} · {task.project.name} ·{' '}
            <code>{task.git.baseCommit ?? task.git.baseBranch}</code>
          </span>
          <span className="hint">
            {COMPARISON_COPY.oldSystem} · {task.comparison.oldProject.name} ·{' '}
            <code>{task.comparison.oldCommit ?? task.comparison.oldRef}</code>
          </span>
        </div>
      )}
      {task.skills !== undefined && <UsedSkills skills={task.skills} />}
      {(task.result !== null || task.nodes.some((node) => node.status === NodeStatus.Done)) && (
        <div>
          <Button
            variant="ghost"
            size="sm"
            icon="sparkle"
            pending={summarize.isPending}
            onClick={() =>
              summarize.ask(SKILLS_COPY.summarizeTask(task.key), undefined, undefined, [], task.project.id)
            }
          >
            {SKILLS_COPY.summarize}
          </Button>
        </div>
      )}
      {summarize.error !== null && <ErrorState error={summarize.error} />}
      {/* In the header, which stays as the task moves on: the main area below changes its layout by state. */}
      {task.attachments.length > 0 && <SentAttachments attachments={task.attachments} />}
      {task.attachments.map(
        ({ id, origin }) =>
          origin !== null &&
          'kind' in origin &&
          origin.kind === AttachmentSource.KnowledgeAnswer && (
            <Link
              key={id}
              to={ROUTES.knowledgeConversation}
              params={{ conversationId: origin.conversationId }}
              search={{ turn: origin.turnId }}
              className="btn ghost sm"
            >
              {KNOWLEDGE_COPY.openTaskSource}
            </Link>
          ),
      )}
      {WORKING.includes(task.status) && <Progress task={task} doing={doing} />}
      {task.status === TaskStatus.Draft && <span className="hint">{C.draft}</span>}
      {start.isError && <ErrorState error={start.error} />}
      {pause.isError && <ErrorState error={pause.error} />}
      {resume.isError && <ErrorState error={resume.error} />}
      {archive.isError && <ErrorState error={archive.error} />}
      {unarchive.isError && <ErrorState error={unarchive.error} />}
      <Dialog
        open={confirming}
        onOpenChange={setConfirming}
        title={C.cancelTitle}
        footer={
          <Button
            variant="danger"
            pending={cancel.isPending}
            onClick={() =>
              cancel.mutate(task.id, {
                onSuccess: () => {
                  setConfirming(false);
                  toast(C.cancelled);
                },
              })
            }
          >
            {C.cancelConfirm}
          </Button>
        }
      >
        <p>{C.cancelBody}</p>
        {cancel.isError && <ErrorState error={cancel.error} />}
      </Dialog>
      <Dialog
        open={deleting}
        onOpenChange={setDeleting}
        title={C.deleteTitle}
        footer={
          <Button variant="danger" pending={remove.isPending} onClick={() => remove.mutate(task.id)}>
            {C.deleteConfirm}
          </Button>
        }
      >
        <p>{C.deleteBody}</p>
        {remove.isError && <ErrorState error={remove.error} />}
      </Dialog>
    </header>
  );
}

/** 「正在：X · 已完成 1 / 3 步 · 已用 12 分钟」: what, how far, how long (14 §3.3, D118). */
function Progress({ task, doing }: { task: TaskDetailDTO; doing: string | null }) {
  const done = task.nodes.filter((n) => FINISHED_STEP.includes(n.status)).length;
  return (
    <span className={styles.doing} data-testid="task-progress">
      {doing !== null && (
        <span>
          {C.doing}
          <Markdown inline source={doing} />
        </span>
      )}
      {task.nodes.length > 0 && <span>{C.stepsDone(done, task.nodes.length)}</span>}
      {task.startedAt !== null && (
        <span>
          <Elapsed since={task.startedAt} />
        </span>
      )}
    </span>
  );
}
