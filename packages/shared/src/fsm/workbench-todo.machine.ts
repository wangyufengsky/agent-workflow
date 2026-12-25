import { WorkbenchTodoStatus } from '../enums/workbench.ts';
import { defineMachine } from './define.ts';

export const WorkbenchTodoEvent = {
  Start: 'start',
  Pause: 'pause',
  Complete: 'complete',
  Reopen: 'reopen',
  Snooze: 'snooze',
} as const;
export type WorkbenchTodoEvent = (typeof WorkbenchTodoEvent)[keyof typeof WorkbenchTodoEvent];

const S = WorkbenchTodoStatus;
const E = WorkbenchTodoEvent;

/** Personal todo lifecycle (58 §4.2). No terminal state: deleted rows are removed. */
export const workbenchTodoMachine = defineMachine<WorkbenchTodoStatus, WorkbenchTodoEvent>({
  entity: 'workbenchTodo',
  states: Object.values(WorkbenchTodoStatus),
  events: Object.values(WorkbenchTodoEvent),
  initial: [S.Todo],
  table: {
    [S.Todo]: { [E.Start]: [S.Doing], [E.Complete]: [S.Done], [E.Snooze]: [S.Snoozed] },
    [S.Doing]: { [E.Pause]: [S.Todo], [E.Complete]: [S.Done], [E.Snooze]: [S.Snoozed] },
    [S.Done]: { [E.Reopen]: [S.Todo] },
    [S.Snoozed]: { [E.Reopen]: [S.Todo], [E.Complete]: [S.Done] },
  },
});
