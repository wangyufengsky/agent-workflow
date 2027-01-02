import { z } from 'zod';
import { commandDefinitionSchema } from '../contracts/api/assistant-commands.ts';
import { OperationRisk } from '../enums/system.ts';
import { defineOperationContract } from './define.ts';

export const listAssistantCommandsOp = defineOperationContract({
  id: 'assistant.listCommands',
  title: 'op.assistant.listCommands',
  description: 'List effective OpenCode commands and local templates without evaluating them',
  input: z.object({ id: z.string().min(1).optional(), projectId: z.string().min(1).optional() }),
  output: z.object({
    items: z.array(commandDefinitionSchema),
    directory: z.string().optional(),
    model: z.string().optional(),
    failed: z.array(z.enum(['host', 'local', 'models'])),
  }),
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/assistant/commands' },
  expose: { palette: false, assistant: false },
  credentialFields: [],
});
