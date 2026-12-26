import { type CollaborationDTO, TASK_DISPLAY_GROUP, TaskStatus } from '@aw/shared';
import type { ReactNode } from 'react';
import { Icon } from '../../components/icon.tsx';
import { ENTITY_COPY as C } from '../../copy/assistant.ts';
import { COLLABORATION_COPY as S } from '../../copy/collaboration.ts';
import { TASK_COPY, TASK_DISPLAY_LABEL } from '../../copy/tasks.ts';
import { QuestionForm } from '../inbox/inbox-card.tsx';
import styles from './assistant.module.css';

type Task = Pick<
  Extract<CollaborationDTO, { kind: 'task' }>,
  'id' | 'key' | 'title' | 'status' | 'stage' | 'done' | 'total' | 'questions' | 'inboxIds'
>;

export function TaskResult({
  task,
  open,
  problem,
  menu,
}: {
  menu?: ReactNode;
  task: Task;
  open: (inboxId?: string) => void;
  problem?: string | null | undefined;
}) {
  const { title, key, done, total, status, inboxIds, questions } = task;
  const progress = total > 0 && done >= 0 && done <= total;
  const label = status === TaskStatus.Draft ? S.draft : TASK_DISPLAY_LABEL[TASK_DISPLAY_GROUP[status]];
  const remaining = inboxIds.filter((id) => !questions.some((question) => question.id === id));
  return (
    <section className={styles.task} data-testid="entity-card" aria-label={`${C.kind.task}：${title}`}>
      <div className="row">
        <button
          type="button"
          className={styles.taskOpen}
          aria-label={C.open}
          aria-description={title}
          title={title}
          onClick={() => open()}
        >
          <span className={styles.taskLine}>
            <span
              className={styles.taskStatus}
              data-wait={inboxIds.length > 0 || undefined}
              data-error={status === TaskStatus.Failed || undefined}
            >
              <Icon
                name={
                  inboxIds.length || status === TaskStatus.Failed
                    ? 'alert'
                    : status === TaskStatus.Completed
                      ? 'check'
                      : 'list'
                }
                size="sm"
              />
              {inboxIds.length ? S.requests(inboxIds.length) : label}
            </span>
            <span className="grow">· {key}</span>
            <span>{C.task}</span>
          </span>
          <span className={styles.taskLine}>
            <strong>{title}</strong>
            <Icon name="chevRight" size="sm" />
          </span>
          {progress && (
            <span
              className={styles.track}
              style={{ gap: `min(var(--s-1), ${25 / total}%)` }}
              role="progressbar"
              aria-label={title}
              aria-valuenow={done}
              aria-valuemin={0}
              aria-valuemax={total}
              aria-valuetext={TASK_COPY.stepsDone(done, total)}
            >
              {Array.from({ length: total }, (_, index) => index + 1).map((step) => (
                <span key={step} data-done={step <= done || undefined} />
              ))}
            </span>
          )}
          {(task.stage || progress || inboxIds.length > 0) && (
            <span className={styles.taskLine}>
              <span>{[inboxIds.length > 0 && label, task.stage].filter(Boolean).join(' · ')}</span>
              {progress && <span>{TASK_COPY.stepsDone(done, total)}</span>}
            </span>
          )}
        </button>
        {menu}
      </div>
      {questions.map((question) =>
        question.payload && 'question' in question.payload ? (
          <div className={styles.inlineQuestion} key={question.id} data-testid="task-question">
            <QuestionForm
              inline
              item={{ id: question.id, taskId: task.id, nodeId: question.nodeId ?? null, payload: question.payload }}
            />
          </div>
        ) : (
          <button key={question.id} type="button" className={styles.handle} onClick={() => open(question.id)}>
            <span>{question.title}</span>
            <span>
              {C.handle} <Icon name="chevRight" size="sm" />
            </span>
          </button>
        ),
      )}
      {remaining.length > 0 && (
        <button type="button" className={styles.handle} onClick={() => open(remaining[0])}>
          <span>{S.requests(remaining.length)}</span>
          <span>
            {C.handle} <Icon name="chevRight" size="sm" />
          </span>
        </button>
      )}
      {problem && <p className={styles.problem}>{problem}</p>}
    </section>
  );
}
