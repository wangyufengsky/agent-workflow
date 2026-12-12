import { z } from 'zod';
import {
  assistantTerminalSchema,
  terminalRefSchema,
  terminalUpdateSchema,
} from '../contracts/api/assistant-terminals.ts';
import { OperationRisk } from '../enums/system.ts';
import { UiMode } from '../enums/ui.ts';
import { defineOperationContract } from './define.ts';

const common = { expose: { palette: false, assistant: false }, credentialFields: [], mode: UiMode.Simple } as const;
const path = '/assistant/conversations/:id/terminals';
const ref = path + '/:terminalId';
const conversation = terminalRefSchema.pick({ id: true });
export const listAssistantTerminalsOp = defineOperationContract({
  ...common,
  id: 'assistant.listTerminals',
  title: 'op.assistant.listTerminals',
  description: 'List terminals belonging to this conversation',
  input: conversation.extend({ activeId: z.string().min(1).optional() }),
  output: z.object({ items: z.array(assistantTerminalSchema) }),
  risk: OperationRisk.Read,
  http: { method: 'GET', path },
});
export const createAssistantTerminalOp = defineOperationContract({
  ...common,
  id: 'assistant.createTerminal',
  title: 'op.assistant.createTerminal',
  description: 'Start a user terminal in the selected workspace',
  input: conversation,
  output: assistantTerminalSchema,
  risk: OperationRisk.Write,
  http: { method: 'POST', path, status: 201 },
});
export const updateAssistantTerminalOp = defineOperationContract({
  ...common,
  id: 'assistant.updateTerminal',
  title: 'op.assistant.updateTerminal',
  description: 'Resize or rename a terminal',
  input: terminalUpdateSchema,
  output: assistantTerminalSchema,
  risk: OperationRisk.Write,
  http: { method: 'PATCH', path: ref },
});
export const writeAssistantTerminalOp = defineOperationContract({
  ...common,
  id: 'assistant.writeTerminal',
  title: 'op.assistant.writeTerminal',
  description: 'Forward user keystrokes to a terminal',
  input: terminalRefSchema.extend({ data: z.string() }),
  output: z.void(),
  credentialFields: ['data'],
  risk: OperationRisk.Critical,
  http: { method: 'POST', path: ref + '/input', status: 204 },
});
export const closeAssistantTerminalOp = defineOperationContract({
  ...common,
  id: 'assistant.closeTerminal',
  title: 'op.assistant.closeTerminal',
  description: 'End a terminal and release its resources',
  input: terminalRefSchema,
  output: z.void(),
  risk: OperationRisk.Critical,
  http: { method: 'DELETE', path: ref, status: 204 },
});
