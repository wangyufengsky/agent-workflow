import { assistantConfirmationMachine } from './assistant-confirmation.machine.ts';
import { assistantDispatchMachine } from './assistant-dispatch.machine.ts';
import { assistantTurnMachine } from './assistant-turn.machine.ts';
import { attemptMachine } from './attempt.machine.ts';
import { deliveryMachine } from './delivery.machine.ts';
import { inboxMachine } from './inbox.machine.ts';
import { nodeMachine } from './node.machine.ts';
import { planMachine } from './plan.machine.ts';
import { previewMachine } from './preview.machine.ts';
import { projectModuleRunMachine } from './project-module-run.machine.ts';
import { runtimeMachine } from './runtime.machine.ts';
import { scheduleMachine } from './schedule.machine.ts';
import { sessionRequestMachine, sessionWaitMachine } from './session-exchange.machine.ts';
import { ruleRunMachine, sessionRuleMachine } from './session-rules.machine.ts';
import { taskMachine } from './task.machine.ts';
import { teamAnalysisMachine } from './team-analysis.machine.ts';
import { worktreeMachine } from './worktree.machine.ts';

export * from './assistant-confirmation.machine.ts';
export * from './assistant-dispatch.machine.ts';
export * from './assistant-turn.machine.ts';
export * from './attempt.machine.ts';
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
export * from './session-exchange.machine.ts';
export * from './session-rules.machine.ts';
export * from './task.machine.ts';
export * from './team-analysis.machine.ts';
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
  sessionRequest: sessionRequestMachine,
  sessionWait: sessionWaitMachine,
  sessionRule: sessionRuleMachine,
  ruleRun: ruleRunMachine,
  assistantDispatch: assistantDispatchMachine,
  assistantTurn: assistantTurnMachine,
  schedule: scheduleMachine,
  preview: previewMachine,
  projectModuleRun: projectModuleRunMachine,
  teamAnalysis: teamAnalysisMachine,
} as const;
