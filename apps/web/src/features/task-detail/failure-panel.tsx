import { ErrorCode, NodeKind, NodeStatus, type TaskDetailDTO, TaskFailedPhase } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Markdown } from '../../components/markdown.tsx';
import { Panel } from '../../components/panel.tsx';
import { toast } from '../../components/toast.tsx';
import { COMMON_COPY } from '../../copy/common.ts';
import { ERROR_COPY } from '../../copy/errors.ts';
import { TASK_COPY as C } from '../../copy/tasks.ts';
import { PageCheckResultView } from '../preview/page-check-result.tsx';
import { RequirementsSection } from '../requirements/requirements-section.tsx';
import { AutoAcceptanceEvidence } from '../tasks/auto-acceptance-evidence.tsx';
import { CheckFailureActions } from '../tasks/check-failure-actions.tsx';
import { checkUnrunnable, failedNodeKeyOf, failureText, pageUnrunnableDetails } from '../tasks/failure-text.ts';
import { nodeQuery, useRetryTask } from '../tasks/tasks.queries.ts';
import { type LastFailure, lastFailure, outputTail } from './last-failure.ts';
import { NodeTab, ReviewOutcome } from './node-drawer.tsx';
import { PerformanceBehavior } from './performance-report.tsx';
import { PerformanceReverify } from './performance-reverify.tsx';
import styles from './task-page.module.css';

/** Lines of a failing command's output shown before「展开全部输出」. */
const OUTPUT_TAIL_LINES = 15;

/**
 * Failed task (14 §3.3): which phase or step and why in the user's words; for a step, what its last attempt ran into
 * (D118). Retry, optionally with a note for the AI, which checks again when the check command could not run; the step's
 * process; the ways out of a failing check command (D116). The only place the task page shows the failure: its inbox
 * item is left out of the side panel.
 */
export function FailurePanel({
  task,
  onOpenStep,
}: {
  task: TaskDetailDTO;
  onOpenStep: (nodeId: string, tab: NodeTab) => void;
}) {
  const retry = useRetryTask();
  const [noting, setNoting] = useState(false);
  const { failure, failedPhase } = task;
  const nodeKey = failure === null ? undefined : failedNodeKeyOf(failure);
  const step = task.nodes.find((n) => n.key === nodeKey);
  if (failure === null || failedPhase === null) return null;
  const unrunnable = checkUnrunnable(failure);
  const page = pageUnrunnableDetails(failure);
  const done = task.nodes.filter((n) => n.status === NodeStatus.Done).length;
  return (
    <Panel title={C.failedTitle}>
      <div className="col" data-testid="failure-panel">
        <p>
          <Markdown inline source={failureText(failedPhase, failure)} />
        </p>
        {step !== undefined && !unrunnable && <LastTry taskId={task.id} nodeId={step.id} />}
        {page !== undefined && page.logTail !== '' && (
          <details>
            <summary className="hint">{C.pageUnrunnableLog}</summary>
            <pre className={styles.output}>{page.logTail}</pre>
          </details>
        )}
        {step !== undefined && done > 0 && <p className="hint">{C.keptSteps(done)}</p>}
        <div className={styles.actions}>
          <Button
            variant="primary"
            icon="refresh"
            pending={retry.isPending}
            onClick={() =>
              retry.mutate({ id: task.id }, { onSuccess: () => toast(unrunnable ? C.rechecked : C.retried) })
            }
          >
            {unrunnable ? C.recheck : C.retry}
          </Button>
          {failedPhase === TaskFailedPhase.Running && !unrunnable && (
            <Button onClick={() => setNoting(true)}>{C.retryWithNote}</Button>
          )}
          {failure.code === ErrorCode.DiffScopeExceeded && task.performanceOptimization !== undefined && (
            <PerformanceReverify id={task.id} paths={task.performanceOptimization.paths} />
          )}
          <CheckFailureActions taskId={task.id} error={failure} />
          {step !== undefined && (
            <Button variant="ghost" icon="chevRight" onClick={() => onOpenStep(step.id, NodeTab.Process)}>
              {C.viewStepProcess}
            </Button>
          )}
        </div>
        {step?.kind === NodeKind.Verify && <RequirementsSection task={task} />}
        {retry.isError && <ErrorState error={retry.error} />}
        <details>
          <summary className="hint">{COMMON_COPY.errorDetails}</summary>
          <pre className={styles.output}>
            {failure.code} · {failure.message}
          </pre>
        </details>
      </div>
      {noting && <RetryNoteDialog taskId={task.id} onClose={() => setNoting(false)} />}
    </Panel>
  );
}

/** What the failed step's last attempt ran into, read from the step (D118). */
function LastTry({ taskId, nodeId }: { taskId: string; nodeId: string }) {
  const node = useQuery(nodeQuery(taskId, nodeId));
  if (node.isError) return <ErrorState error={node.error} onRetry={() => void node.refetch()} />;
  if (node.data === undefined) return null;
  const last = lastFailure(node.data);
  const run = node.data.result?.performanceRun;
  return run !== undefined && last?.kind !== 'attempt' ? (
    <PerformanceBehavior title={node.data.title} run={run} />
  ) : last === null ? null : (
    <LastFailureView taskId={taskId} last={last} />
  );
}

function LastFailureView({ taskId, last }: { taskId: string; last: LastFailure }) {
  const [full, setFull] = useState(false);
  switch (last.kind) {
    case 'command': {
      const { check } = last;
      const { tail, cut } = outputTail(check.output, OUTPUT_TAIL_LINES);
      return (
        <div className="col" data-testid="last-failure">
          {check.autoSelection === undefined ? (
            <Markdown inline source={C.lastCommand(check.command, check.exitCode, check.timedOut)} />
          ) : (
            <AutoAcceptanceEvidence check={check} />
          )}
          <pre className={styles.output}>{full ? check.output : tail}</pre>
          {cut && (
            <span>
              <Button size="sm" variant="ghost" onClick={() => setFull(!full)}>
                {full ? C.tailOutput : C.fullOutput}
              </Button>
            </span>
          )}
        </div>
      );
    }
    case 'page':
      return (
        <div className="col" data-testid="last-failure">
          <span>{C.lastPage}</span>
          <PageCheckResultView taskId={taskId} check={last.check} />
        </div>
      );
    case 'scope':
      return (
        <pre className={styles.output} data-testid="last-failure">
          {last.paths.join('\n')}
        </pre>
      );
    case 'review':
      return (
        <div className="col" data-testid="last-failure">
          <span>{C.lastReview}</span>
          <ReviewOutcome check={last.check} />
        </div>
      );
    case 'attempt':
      if (last.error?.code === ErrorCode.PerformancePreviewActive)
        return (
          <p className="hint" data-testid="last-failure">
            {ERROR_COPY[last.error.code]}
          </p>
        );
      return (
        <p className="hint" data-testid="last-failure">
          {C.lastAttempt(last.aborted, last.error?.code)}
          {last.error?.code === ErrorCode.AttemptSessionError && <span className="mono"> {last.error.message}</span>}
        </p>
      );
  }
}

/** Retry with a note the failed steps' next attempt gets (D118). */
function RetryNoteDialog({ taskId, onClose }: { taskId: string; onClose: () => void }) {
  const [note, setNote] = useState('');
  const retry = useRetryTask();
  const send = () =>
    retry.mutate(
      { id: taskId, feedback: note.trim() },
      {
        onSuccess: () => {
          toast(C.retried);
          onClose();
        },
      },
    );
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={C.retryNoteTitle}
      description={C.retryNoteBody}
      footer={
        <Button variant="primary" icon="refresh" pending={retry.isPending} disabled={note.trim() === ''} onClick={send}>
          {C.retry}
        </Button>
      }
    >
      <textarea
        className="textarea"
        rows={3}
        aria-label={C.retryNoteField}
        placeholder={C.retryNotePlaceholder}
        value={note}
        onChange={(e) => setNote(e.target.value)}
      />
      {retry.isError && <ErrorState error={retry.error} />}
    </Dialog>
  );
}
