import { z } from 'zod';
import { commandDefinitionSchema } from '../contracts/api/assistant-commands.ts';
import { OperationRisk } from '../enums/system.ts';
import { UiMode } from '../enums/ui.ts';
import { defineOperationContract } from './define.ts';

export const listAssistantCommandsOp = defineOperationContract({
  id: 'assistant.listCommands',
  title: 'op.assistant.listCommands',
  description: 'List available command templates without evaluating them',
  input: z.object({ id: z.string().min(1).optional() }),
  output: z.object({ items: z.array(commandDefinitionSchema) }),
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/assistant/commands' },
  expose: { palette: false, assistant: false },
  credentialFields: [],
  mode: UiMode.Simple,
});
