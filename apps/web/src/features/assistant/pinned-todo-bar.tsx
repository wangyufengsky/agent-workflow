import type { AssistantConversationDTO } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Icon } from '../../components/icon.tsx';
import { DEV_COPY as C } from '../../copy/assistant-workbench.ts';
import { assistantTodosQuery } from './assistant.queries.ts';
import styles from './todo-list.module.css';
import { todoCounts } from './todo-list.ts';
import { TodoItems } from './todo-list.tsx';

export function PinnedTodoBar({ conversation }: { conversation: AssistantConversationDTO }) {
  const todos = useQuery(assistantTodosQuery(conversation.id));
  const [open, setOpen] = useState(false);

  if (!todos.isSuccess || todos.data.items.length === 0) return null;
  const { items } = todos.data;

  const { completed, total, percent, allDone, active, nextPending } = todoCounts(items);
  const running = conversation.busy;
  const label = allDone
    ? C.todoAllDone(completed, total)
    : !running
      ? C.todoUnfinished(total - completed)
      : active !== undefined
        ? C.todoRunning(active.content)
        : nextPending !== undefined
          ? C.todoPending(nextPending.content)
          : C.todoList;

  return (
    <div className={styles.pinnedWrap} data-testid="pinned-todo-bar">
      <div className={styles.pinned} data-done={allDone}>
        <button type="button" className={styles.pinnedTrigger} aria-expanded={open} onClick={() => setOpen(!open)}>
          <span className={styles.pinnedLead} aria-hidden="true">
            {allDone ? (
              <Icon name="check" size="sm" />
            ) : running && active !== undefined ? (
              <span className={styles.ring} />
            ) : (
              <span className={styles.pinnedPendingDot} />
            )}
          </span>
          <span className={styles.pinnedLabel} title={label}>
            {label}
          </span>
          <span className={styles.pinnedProgress}>
            <span className={styles.miniBar} aria-hidden="true">
              <span className={styles.barFill} style={{ width: `${percent}%` }} />
            </span>
            <span>{C.todoProgress(completed, total)}</span>
            <span className={styles.chev} aria-hidden="true">
              <Icon name="chevRight" size="sm" />
            </span>
          </span>
        </button>
        {open && (
          <div className={styles.drawer}>
            <TodoItems items={items} running={running} />
          </div>
        )}
      </div>
    </div>
  );
}
