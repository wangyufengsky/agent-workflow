import { assistantConfirmationMachine } from './assistant-confirmation.machine.ts';
import { assistantTurnMachine } from './assistant-turn.machine.ts';
import { attemptMachine } from './attempt.machine.ts';
import { conditionWaitMachine } from './condition-wait.machine.ts';
import { deliveryMachine } from './delivery.machine.ts';
import { inboxMachine } from './inbox.machine.ts';
import { nodeMachine } from './node.machine.ts';
import { planMachine } from './plan.machine.ts';
import { previewMachine } from './preview.machine.ts';
import { projectModuleRunMachine } from './project-module-run.machine.ts';
import { runtimeMachine } from './runtime.machine.ts';
import { scheduleMachine } from './schedule.machine.ts';
import { taskMachine } from './task.machine.ts';
import { teamAnalysisMachine } from './team-analysis.machine.ts';
import { workbenchReportMachine } from './workbench-report.machine.ts';
import { workbenchTodoMachine } from './workbench-todo.machine.ts';
import { worktreeMachine } from './worktree.machine.ts';

export * from './assistant-confirmation.machine.ts';
export * from './assistant-turn.machine.ts';
export * from './attempt.machine.ts';
export * from './condition-wait.machine.ts';
export * from './define.ts';
export * from './delivery.machine.ts';
export * from './inbox.machine.ts';
export * from './mermaid.ts';
export * from './node.machine.ts';
export * from './plan.machine.ts';
export * from './preview.machine.ts';
export * from './project-module-run.machine.ts';
export * from './runtime.machine.ts';
export * from './schedule.machine.ts';
export * from './task.machine.ts';
export * from './team-analysis.machine.ts';
export * from './workbench-report.machine.ts';
export * from './workbench-todo.machine.ts';
export * from './worktree.machine.ts';

/** Every machine documented in docs/09, keyed by its doc marker name. */
export const MACHINES = {
  task: taskMachine,
  node: nodeMachine,
  attempt: attemptMachine,
  plan: planMachine,
  worktree: worktreeMachine,
  delivery: deliveryMachine,
  inbox: inboxMachine,
  runtime: runtimeMachine,
  assistantConfirmation: assistantConfirmationMachine,
  assistantTurn: assistantTurnMachine,
  conditionWait: conditionWaitMachine,
  schedule: scheduleMachine,
  preview: previewMachine,
  projectModuleRun: projectModuleRunMachine,
  teamAnalysis: teamAnalysisMachine,
  workbenchTodo: workbenchTodoMachine,
  workbenchReport: workbenchReportMachine,
} as const;
