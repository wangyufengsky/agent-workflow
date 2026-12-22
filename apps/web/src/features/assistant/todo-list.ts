import { assistantTodoSchema, type TranscriptEntry, TranscriptEntryKind } from '@aw/shared';
import type { z } from 'zod';

export type AssistantTodoItem = z.infer<typeof assistantTodoSchema>;
export type TodoChangeKind = 'added' | 'done';

export type AnnotatedTodo = {
  todo: AssistantTodoItem;
  key: string;
  change?: TodoChangeKind;
};

export type TodoSnapshot = {
  items: AssistantTodoItem[];
  previous?: AssistantTodoItem[];
};

const todoListSchema = assistantTodoSchema.array();

/** Parses a `todowrite` tool input into validated items; returns null when incomplete or malformed. */
export function parseTodosInput(input: Record<string, unknown>): AssistantTodoItem[] | null {
  const parsed = todoListSchema.safeParse(input.todos);
  return parsed.success ? parsed.data : null;
}

/** Progress counters for a todo list; cancelled items are excluded from the completion denominator when possible. */
export function todoCounts(items: readonly AssistantTodoItem[]) {
  const completed = items.filter((item) => item.status === 'completed').length;
  const cancelled = items.filter((item) => item.status === 'cancelled').length;
  const effectiveTotal = items.length - cancelled;
  const total = effectiveTotal > 0 ? effectiveTotal : items.length;
  const percent = total > 0 ? Math.min(100, Math.round((completed / total) * 100)) : 0;
  const active = items.find((item) => item.status === 'in_progress');
  const nextPending = items.find((item) => item.status === 'pending');
  const allDone = items.length > 0 && active === undefined && nextPending === undefined;
  return { completed, total, percent, allDone, active, nextPending };
}

/** Marks items added or newly completed relative to the previous `todowrite` snapshot. */
export function annotateTodoChanges(
  current: readonly AssistantTodoItem[],
  previous?: readonly AssistantTodoItem[],
): { items: AnnotatedTodo[]; addedCount: number; doneCount: number } {
  const prevStatus = new Map<string, string>();
  if (previous !== undefined) {
    for (const item of previous) prevStatus.set(item.content, item.status);
  }
  const seen = new Map<string, number>();
  let addedCount = 0;
  let doneCount = 0;
  const items = current.map((todo) => {
    const occurrence = seen.get(todo.content) ?? 0;
    seen.set(todo.content, occurrence + 1);
    const key = `${todo.content}\u0000${occurrence}`;
    if (previous === undefined) return { todo, key };
    const before = prevStatus.get(todo.content);
    if (before === undefined) {
      addedCount += 1;
      return { todo, key, change: 'added' as const };
    }
    if (todo.status === 'completed' && before !== 'completed') {
      doneCount += 1;
      return { todo, key, change: 'done' as const };
    }
    return { todo, key };
  });
  return { items, addedCount, doneCount };
}

/** Builds a lookup from each completed valid `todowrite` ToolCall `seq` to its items and preceding snapshot. */
export function todoSnapshots(
  entries: readonly TranscriptEntry[],
  results?: ReadonlyMap<string, Extract<TranscriptEntry, { kind: typeof TranscriptEntryKind.ToolResult }>>,
): Map<number, TodoSnapshot> {
  const snapshots = new Map<number, TodoSnapshot>();
  let previous: AssistantTodoItem[] | undefined;
  for (const entry of entries) {
    if (entry.kind !== TranscriptEntryKind.ToolCall || entry.data.tool !== 'todowrite') continue;
    if (results !== undefined && results.get(entry.data.callId)?.data.status !== 'completed') continue;
    const items = parseTodosInput(entry.data.input);
    if (items === null) continue;
    snapshots.set(entry.seq, previous === undefined ? { items } : { items, previous });
    previous = items;
  }
  return snapshots;
}
