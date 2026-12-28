import { Icon } from '../../components/icon.tsx';
import { DEV_COPY as C } from '../../copy/assistant-workbench.ts';
import { QuoteButton } from './conversation-references.tsx';
import styles from './todo-list.module.css';
import { type AssistantTodoItem, annotateTodoChanges, todoCounts } from './todo-list.ts';

const priorityLabel = (priority: string) =>
  priority === 'high' || priority === 'medium' || priority === 'low' ? C.todoPriority[priority] : priority;

const priorityTone = (priority: string) =>
  priority === 'high' || priority === 'medium' || priority === 'low' ? priority : 'low';

function todoLabel(status: string, running: boolean) {
  if (status === 'in_progress') return running ? C.in_progress : C.todoLastActive;
  return status === 'pending' || status === 'completed' || status === 'cancelled' ? C[status] : status;
}

function TodoStatusMark({ status, running }: { status: string; running: boolean }) {
  if (status === 'completed') return <Icon name="check" size="sm" />;
  if (status === 'in_progress')
    return running ? <span className={styles.ring} aria-hidden="true" /> : <Icon name="clock" size="sm" />;
  if (status === 'cancelled') return <Icon name="minus" size="sm" />;
  return null;
}

export function TodoItems({
  items,
  previous,
  running = false,
  showPriority = true,
}: {
  items: readonly AssistantTodoItem[];
  previous?: readonly AssistantTodoItem[] | undefined;
  running?: boolean;
  showPriority?: boolean;
}) {
  const { items: annotated } = annotateTodoChanges(items, previous);
  return (
    <ul className={styles.list}>
      {annotated.map(({ todo, key, change }) => {
        const label = todoLabel(todo.status, running);
        return (
          <li
            key={key}
            className={styles.item}
            data-status={todo.status}
            data-change={change}
            aria-label={`${label} · ${todo.content}`}
          >
            <span className={styles.check} aria-hidden="true">
              <TodoStatusMark status={todo.status} running={running} />
            </span>
            <span className={styles.text}>{todo.content}</span>
            {change === 'added' && (
              <span className={styles.tag} data-tone="added">
                {C.todoAdded}
              </span>
            )}
            {change === 'done' && (
              <span className={styles.tag} data-tone="done">
                {C.todoJustDone}
              </span>
            )}
            {showPriority && change === undefined && todo.status !== 'completed' && todo.status !== 'cancelled' && (
              <span className={styles.tag} data-tone={priorityTone(todo.priority)}>
                {priorityLabel(todo.priority)}
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** Inline snapshot card rendered for each `todowrite` tool call inside the conversation stream. */
export function TodoCard({
  items,
  previous,
}: {
  items: readonly AssistantTodoItem[];
  previous?: readonly AssistantTodoItem[] | undefined;
}) {
  const { completed, total, percent } = todoCounts(items);
  const { addedCount, doneCount } = annotateTodoChanges(items, previous);
  const delta = C.todoDelta(addedCount, doneCount);
  return (
    <section className={styles.card} aria-label={C.todoList} data-testid="assistant-todo-card">
      <div className={styles.cardHead}>
        <span className={styles.cardTitle}>
          <Icon name="list" size="sm" />
          {C.todoList}
        </span>
        <span className={styles.count}>{C.todoProgress(completed, total)}</span>
        <span className={styles.bar} aria-hidden="true">
          <span className={styles.barFill} style={{ width: `${percent}%` }} />
        </span>
        {delta !== '' && <span className={styles.delta}>{delta}</span>}
        <QuoteButton
          citation={{
            kind: 'card',
            text: [C.todoList, ...items.map((todo) => `${todoLabel(todo.status, false)} · ${todo.content}`)].join('\n'),
          }}
        />
      </div>
      <TodoItems items={items} previous={previous} />
    </section>
  );
}
