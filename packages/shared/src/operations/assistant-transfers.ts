import { z } from 'zod';
import {
  taskTransferSchema,
  transferRequestSchema,
  transferTargetInputSchema,
  transferTargetSchema,
} from '../contracts/api/assistant-transfers.ts';
import { taskDetailSchema } from '../contracts/api/tasks.ts';
import { OperationRisk } from '../enums/system.ts';
import { UiMode } from '../enums/ui.ts';
import { defineOperationContract } from './define.ts';

const common = { expose: { palette: false, assistant: false }, credentialFields: [], mode: UiMode.Simple } as const;
const path = '/assistant/task-transfers';
export const listTaskTransfersOp = defineOperationContract({
  ...common,
  id: 'assistant.taskTransfers',
  title: 'op.assistant.taskTransfers',
  description: 'List task origins and current status',
  input: z.object({}),
  output: z.array(taskTransferSchema),
  risk: OperationRisk.Read,
  http: { method: 'GET', path },
});
export const transferTargetOp = defineOperationContract({
  ...common,
  id: 'assistant.transferTarget',
  title: 'op.assistant.transferTarget',
  description: 'Resolve task baseline and current workflow roles',
  input: transferTargetInputSchema,
  output: transferTargetSchema,
  risk: OperationRisk.Read,
  http: { method: 'GET', path: path + '/target' },
});
export const transferTaskOp = defineOperationContract({
  ...common,
  id: 'assistant.transferTask',
  title: 'op.assistant.transferTask',
  description: 'Create a task with confirmed conversation materials',
  input: transferRequestSchema,
  output: taskDetailSchema,
  risk: OperationRisk.Write,
  http: { method: 'POST', path, status: 201 },
});
export const transferOperations = [listTaskTransfersOp, transferTargetOp, transferTaskOp] as const;
