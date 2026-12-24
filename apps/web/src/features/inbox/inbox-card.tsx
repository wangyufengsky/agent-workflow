import {
  AttemptKind,
  BASH_PERMISSION,
  FailureAction,
  type InboxItemDTO,
  type InboxItemOf,
  InboxKind,
  NodeKind,
  NodeStatus,
  PermissionDecision,
  projectBashPatterns,
} from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { type FormEvent, useState } from 'react';
import { ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Markdown } from '../../components/markdown.tsx';
import { ATTEMPT_KIND_LABEL, permissionLabel } from '../../copy/attempts.ts';
import { COLLABORATION_COPY } from '../../copy/collaboration.ts';
import { ERROR_COPY } from '../../copy/errors.ts';
import { SCHEDULES_COPY } from '../../copy/schedules.ts';
import { INBOX_COPY as C, TASK_COPY } from '../../copy/tasks.ts';
import { SourceEntry } from '../assistant/source-entry.tsx';
import { openWorkspaceTab } from '../assistant/workspace-state.ts';
import { attemptQuery } from '../attempts/attempt.queries.ts';
import { RequirementsSection } from '../requirements/requirements-section.tsx';
import { schedulesQuery } from '../schedules/schedules.queries.ts';
import { CheckFailureActions } from '../tasks/check-failure-actions.tsx';
import { FailureContext } from '../tasks/failure-context.tsx';
import { checkUnrunnable, failureText } from '../tasks/failure-text.ts';
import { taskQuery, tasksQuery } from '../tasks/tasks.queries.ts';
import { type InboxResponse, useDismissInbox, useQuestionReply, useResolveInbox } from './inbox.queries.ts';
import styles from './inbox-card.module.css';

type CardProps<K extends InboxItemDTO['kind']> = {
  item: InboxItemOf<K>;
  resolve: (response: InboxResponse) => void;
  pending: boolean;
};

export function QuestionForm({
  item,
  inline,
  onHandoff,
}: {
  item: Pick<InboxItemOf<typeof InboxKind.Question>, 'id' | 'taskId' | 'nodeId' | 'payload'>;
  inline?: boolean;
  onHandoff?: (() => void) | undefined;
}) {
  const { answer, setAnswer, pending, reply: resolve, error } = useQuestionReply(item.id);
  const { question, options } = 'question' in item.payload ? item.payload : C.designContinuation;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!pending && answer.trim() !== '') resolve({ answer: answer.trim() });
  };
  return (
    <>
      <Markdown source={question} />
      {item.taskId &&
        item.nodeId &&
        (inline ? (
          <Link to={ROUTES.node} params={{ taskId: item.taskId, nodeId: item.nodeId }} search={{ question: item.id }}>
            {COLLABORATION_COPY.originalQuestion}
          </Link>
        ) : (
          <SourceEntry
            onOpened={onHandoff}
            source={{ kind: 'question', id: item.taskId, nodeId: item.nodeId, questionId: item.id }}
          />
        ))}
      {item.payload.blocking && <span className="hint">{C.blocking}</span>}
      {'defaultAssumption' in item.payload && item.payload.defaultAssumption !== undefined && (
        <span className="hint">
          {C.defaultAssumption}
          <Markdown inline source={item.payload.defaultAssumption} />
        </span>
      )}
      {options !== undefined && (
        <div className={styles.options}>
          {options.map((option) => (
            <Button key={option} size="sm" disabled={pending} onClick={() => resolve({ answer: option })}>
              <Markdown inline source={option} />
            </Button>
          ))}
        </div>
      )}
      <form className="row" onSubmit={submit}>
        <input
          className="input grow"
          aria-label={C.answerPlaceholder}
          placeholder={C.answerPlaceholder}
          value={answer}
          onChange={(e) => setAnswer(e.target.value)}
        />
        <Button type="submit" variant="primary" size="sm" pending={pending} disabled={answer.trim() === ''}>
          {C.submit}
        </Button>
      </form>
      {error && <ErrorState error={error} />}
    </>
  );
}

function PermissionCard({ item, resolve, pending }: CardProps<typeof InboxKind.Permission>) {
  // 旧卡和知识问答等会话仍需展示旧式通配授权的实际范围。
  const remembered =
    item.payload.bashGrant === undefined && item.payload.permission === BASH_PERMISSION
      ? projectBashPatterns(item.payload.patterns)
      : [];
  return (
    <>
      <span className="sub">
        {C.wantsTo}（{permissionLabel(item.payload.permission)}）
      </span>
      {item.payload.reason && <p>{item.payload.reason}</p>}
      <code className={styles.command}>{item.payload.bashGrant?.command ?? item.payload.patterns.join('\n')}</code>
      <div className={styles.actions}>
        <Button
          variant="primary"
          size="sm"
          disabled={pending}
          onClick={() => resolve({ decision: PermissionDecision.Once })}
        >
          {C.allowOnce}
        </Button>
        {item.payload.bashGrant ? (
          <>
            <Button
              size="sm"
              disabled={pending}
              onClick={() => resolve({ decision: PermissionDecision.Always, scope: 'task' })}
            >
              {C.allowTask}
            </Button>
            {item.payload.projectGrantAvailable && (
              <Button
                size="sm"
                disabled={pending}
                onClick={() => resolve({ decision: PermissionDecision.Always, scope: 'project' })}
              >
                {C.allowProject}
              </Button>
            )}
          </>
        ) : (
          item.payload.bashGrant === undefined && (
            <Button size="sm" disabled={pending} onClick={() => resolve({ decision: PermissionDecision.Always })}>
              {remembered.length ? C.allowProject : C.allowSession}
            </Button>
          )
        )}
        <Button
          variant="danger"
          size="sm"
          disabled={pending}
          onClick={() => resolve({ decision: PermissionDecision.Reject })}
        >
          {C.reject}
        </Button>
      </div>
      {item.payload.bashGrant && <p className="hint">{C.grantDirectory(item.payload.bashGrant.relativeDirectory)}</p>}
      {remembered.length > 0 && <p className="hint">{C.alwaysRemembers(remembered.join('、'))}</p>}
    </>
  );
}

function AcceptanceCard({ item, resolve, pending }: CardProps<typeof InboxKind.Acceptance>) {
  const [rejecting, setRejecting] = useState(false);
  const [feedback, setFeedback] = useState('');
  return (
    <>
      <p className={styles.title}>{item.title}</p>
      {rejecting ? (
        <form
          className="col"
          onSubmit={(e) => {
            e.preventDefault();
            resolve({ accepted: false, feedback: feedback.trim() });
          }}
        >
          <textarea
            className="textarea"
            rows={3}
            aria-label={C.rejectPlaceholder}
            placeholder={C.rejectPlaceholder}
            value={feedback}
            onChange={(e) => setFeedback(e.target.value)}
          />
          <div className={styles.actions}>
            <Button type="submit" variant="danger" size="sm" pending={pending} disabled={feedback.trim() === ''}>
              {C.rejectStep}
            </Button>
          </div>
        </form>
      ) : (
        <div className={styles.actions}>
          <Button variant="primary" size="sm" pending={pending} onClick={() => resolve({ accepted: true })}>
            {C.accept}
          </Button>
          <Button size="sm" onClick={() => setRejecting(true)}>
            {C.rejectStep}
          </Button>
        </div>
      )}
    </>
  );
}

function FailureCard({ item, resolve, pending }: CardProps<typeof InboxKind.Failure>) {
  const { error } = item.payload;
  return (
    <>
      <p className={styles.title}>
        <Markdown inline source={failureText(item.payload.phase, error)} />
      </p>
      <div className={styles.actions}>
        <Button variant="primary" size="sm" disabled={pending} onClick={() => resolve({ action: FailureAction.Retry })}>
          {checkUnrunnable(error) ? TASK_COPY.recheck : C.retry}
        </Button>
        {item.taskId !== null && <CheckFailureActions taskId={item.taskId} error={error} size="sm" />}
        {item.taskId !== null && <FailedChecklistAction taskId={item.taskId} />}
        <Button variant="danger" size="sm" disabled={pending} onClick={() => resolve({ action: FailureAction.Cancel })}>
          {C.cancelTask}
        </Button>
      </div>
    </>
  );
}

function FailedChecklistAction({ taskId }: { taskId: string }) {
  const task = useQuery(taskQuery(taskId)).data;
  const [open, setOpen] = useState(false);
  if (
    task === undefined ||
    !task.nodes.some((node) => node.kind === NodeKind.Verify && node.status === NodeStatus.Failed)
  )
    return null;
  return (
    <>
      <Button size="sm" onClick={() => setOpen(true)}>
        {TASK_COPY.editRequirementsAndReverify}
      </Button>
      {open && (
        <Dialog open onOpenChange={setOpen} title={TASK_COPY.editRequirementsAndReverify}>
          {task.failure !== null && task.failedPhase !== null && (
            <FailureContext taskId={task.id} phase={task.failedPhase} error={task.failure} />
          )}
          <RequirementsSection task={task} />
        </Dialog>
      )}
    </>
  );
}

function TaskLink({ item, label }: { item: InboxItemDTO; label: string }) {
  if (item.taskId === null) return null;
  return (
    <Link to={ROUTES.task} params={{ taskId: item.taskId }} className="btn primary sm">
      {label}
    </Link>
  );
}

/** Kinds whose card text does not name the step it came from. */
const NAMES_NO_STEP = new Set<InboxKind>([InboxKind.Question, InboxKind.Permission]);

/**
 * Where an item comes from (14 §3.6): the schedule that started its task (22 §6), its task (unless the list already
 * groups by it) and, for questions and permissions, its step; other items without a task come from a knowledge
 * question or a PPT, told by its attempt. The task comes from the one task list every card shares; only questions
 * and permissions, which belong to running steps, read their task's steps. A schedule has at most one task that has
 * not ended, its `activeTask`.
 */
function useSource(item: InboxItemDTO, showTask: boolean): string | undefined {
  const needsStep = item.taskId !== null && item.nodeId !== null && NAMES_NO_STEP.has(item.kind);
  const tasks = useQuery({ ...tasksQuery(), enabled: showTask && item.taskId !== null }).data;
  const detail = useQuery({ ...taskQuery(item.taskId ?? ''), enabled: needsStep }).data;
  const schedules = useQuery(schedulesQuery()).data;
  const attempt = useQuery({
    ...attemptQuery(item.attemptId ?? ''),
    enabled: item.taskId === null && item.attemptId !== null,
  }).data;
  if (item.kind === InboxKind.ScheduleFailure) return SCHEDULES_COPY.fromSchedule(item.title);
  if (item.taskId === null) {
    if (attempt === undefined) return undefined;
    if (attempt.kind === AttemptKind.Research) return C.fromKnowledge;
    if (attempt.kind === AttemptKind.DeckOutline || attempt.kind === AttemptKind.DeckSlides) return C.fromPpt;
    return ATTEMPT_KIND_LABEL[attempt.kind];
  }
  const parts: string[] = [];
  const schedule = schedules?.find((s) => s.activeTask?.id === item.taskId);
  if (schedule !== undefined) parts.push(SCHEDULES_COPY.fromSchedule(schedule.title));
  const task = tasks?.find((t) => t.id === item.taskId);
  if (showTask && task !== undefined) parts.push(C.inTask(task.key, task.title));
  const step = detail?.nodes.find((n) => n.id === item.nodeId);
  if (step !== undefined) parts.push(C.inStep(step.title));
  return parts.length === 0 ? undefined : parts.join(' · ');
}

/** One open item, handled where it is shown (14 §3.6); `showTask` is off where the list is already the task's. */
export function InboxCard({
  item,
  showTask = true,
  conversationId,
  onHandoff,
}: {
  item: InboxItemDTO;
  showTask?: boolean;
  conversationId?: string;
  onHandoff?: () => void;
}) {
  const resolve = useResolveInbox();
  const dismiss = useDismissInbox();
  const label = useSource(item, showTask);
  const props = {
    pending: resolve.isPending,
    resolve: (response: InboxResponse) => resolve.mutate({ id: item.id, response }),
  };
  return (
    <article className={styles.card} data-testid={`inbox-${item.kind}`}>
      <header className={styles.head}>
        <span className={`chip ${styles.kind}`}>{C.kind[item.kind]}</span>
        {label !== undefined && <span className="ellipsis">{label}</span>}
        {conversationId && item.taskId && (
          <Button
            size="sm"
            onClick={() => {
              if (item.taskId)
                openWorkspaceTab(conversationId, {
                  kind: 'task',
                  id: item.taskId,
                  title: item.title,
                  inboxId: item.id,
                });
            }}
          >
            {COLLABORATION_COPY.viewTask}
          </Button>
        )}
      </header>
      {item.kind === InboxKind.Question && <QuestionForm item={item} onHandoff={onHandoff} />}
      {item.kind === InboxKind.Permission && <PermissionCard item={item} {...props} />}
      {item.kind === InboxKind.Acceptance && <AcceptanceCard item={item} {...props} />}
      {item.kind === InboxKind.Failure && <FailureCard item={item} {...props} />}
      {item.kind === InboxKind.Plan && (
        <>
          <p className={styles.title}>{C.planBody(item.payload.version)}</p>
          <div className={styles.actions}>
            <TaskLink item={item} label={C.confirmPlan} />
          </div>
        </>
      )}
      {item.kind === InboxKind.Delivery && (
        <>
          <p className={styles.title}>{C.deliveryReady}</p>
          <div className={styles.actions}>
            <TaskLink item={item} label={C.viewResult} />
            <Button size="sm" pending={dismiss.isPending} onClick={() => dismiss.mutate(item.id)}>
              {C.dismiss}
            </Button>
          </div>
        </>
      )}
      {item.kind === InboxKind.ScheduleFailure && (
        <>
          <p className={styles.title}>{SCHEDULES_COPY.failedBecause(ERROR_COPY[item.payload.error.code])}</p>
          <span className="hint">{SCHEDULES_COPY.pausedByFailure}</span>
          <div className={styles.actions}>
            <Link to={ROUTES.schedule} params={{ scheduleId: item.payload.scheduleId }} className="btn primary sm">
              {SCHEDULES_COPY.open}
            </Link>
            <Button size="sm" pending={dismiss.isPending} onClick={() => dismiss.mutate(item.id)}>
              {C.dismiss}
            </Button>
          </div>
        </>
      )}
      {resolve.isError && <ErrorState error={resolve.error} />}
      {dismiss.isError && <ErrorState error={dismiss.error} />}
    </article>
  );
}
