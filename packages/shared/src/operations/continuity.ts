import { automationChangeSchema, automationSchema, conversationRef } from '../contracts/api/continuity.ts';
import { OperationRisk } from '../enums/system.ts';
import { defineOperationContract } from './define.ts';

const common = { expose: { palette: false, assistant: false }, credentialFields: [] } as const;
const path = '/assistant/conversations/:id/automation';
export const assistantAutomationOp = defineOperationContract({
  ...common,
  id: 'assistant.automation',
  title: 'op.assistant.automation',
  description: 'Inspect automatic work and delivery receipts',
  input: conversationRef,
  output: automationSchema,
  risk: OperationRisk.Read,
  http: { method: 'GET', path },
});
export const changeAssistantAutomationOp = defineOperationContract({
  ...common,
  id: 'assistant.changeAutomation',
  title: 'op.assistant.changeAutomation',
  description: 'Pause, resume, stop or reconcile automatic work',
  input: automationChangeSchema,
  output: automationSchema,
  risk: OperationRisk.Critical,
  http: { method: 'POST', path },
});
export const continuityOperations = [assistantAutomationOp, changeAssistantAutomationOp] as const;
