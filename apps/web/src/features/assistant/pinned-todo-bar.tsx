import {
  type AssistantConversationDTO,
  getAssistantTodosOp,
  type TranscriptEntry,
  TranscriptEntryKind,
} from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { Icon } from '../../components/icon.tsx';
import { DEV_COPY as C } from '../../copy/assistant-workbench.ts';
import { useAssistantHistory } from './assistant.queries.ts';
import styles from './todo-list.module.css';
import { todoCounts } from './todo-list.ts';
import { TodoItems } from './todo-list.tsx';

/** Shared TanStack Query hook for a conversation's live todo list. */
export function useAssistantTodos(id: string, entries: readonly TranscriptEntry[], enabled = true) {
  const todoEvent = entries.findLast((e) => e.kind === TranscriptEntryKind.ToolResult && e.data.tool === 'todowrite');
  return useQuery({
    queryKey: ['todos', id, todoEvent?.seq],
    queryFn: () => callOperation(getAssistantTodosOp, { id }),
    enabled,
  });
}

/** Claude Code-style expandable todo strip docked above the composer when the session has todos. */
export function PinnedTodoBar({ conversation }: { conversation: AssistantConversationDTO }) {
  const { entries } = useAssistantHistory(conversation.id);
  const hasTodoEvent = entries.some((e) => e.kind === TranscriptEntryKind.ToolResult && e.data.tool === 'todowrite');
  const todos = useAssistantTodos(conversation.id, entries, conversation.usage.latest !== null || hasTodoEvent);
  const [open, setOpen] = useState(false);

  const items = todos.data?.items;
  if (items === undefined || items.length === 0) return null;

  const { completed, total, percent, allDone, active, nextPending } = todoCounts(items);
  const label = allDone
    ? C.todoAllDone(completed, total)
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
            ) : active !== undefined ? (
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
            <TodoItems items={items} />
          </div>
        )}
      </div>
    </div>
  );
}
