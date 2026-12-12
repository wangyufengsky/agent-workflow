import { z } from 'zod';
import { taskStatusSchema } from '../../enums/task.ts';
import { workspaceReferenceSchema } from './assistant-workbench.ts';
import { skillRefSchema } from './skills.ts';
import { createTaskRequestSchema } from './tasks.ts';

export const transferTargetInputSchema = z.object({
  id: z.string().optional(),
  projectId: z.string(),
  workflowId: z.string(),
  ref: z.string().trim().min(1).optional(),
});
export type TransferTargetInput = z.infer<typeof transferTargetInputSchema>;
export const transferTargetSchema = z.object({
  ref: z.string(),
  revision: z.string(),
  commit: z.string(),
  roles: z.array(z.string()),
  changes: z.array(z.string()),
  bound: z.array(skillRefSchema),
});
export const transferSourceSchema = z.object({
  id: z.string(),
  seq: z.int().positive().optional(),
  requestId: z.string().min(1).max(128),
  ref: z.string().trim().min(1).optional(),
  revision: z.string(),
  skills: z.array(skillRefSchema),
  workspaceFiles: z.array(workspaceReferenceSchema),
});
export type TransferSource = z.infer<typeof transferSourceSchema>;
export const transferRequestSchema = z.object({ source: transferSourceSchema, task: createTaskRequestSchema });
export const taskTransferSchema = z.object({
  taskId: z.string(),
  conversationId: z.string(),
  seq: z.number(),
  title: z.string(),
  status: taskStatusSchema,
  available: z.boolean(),
});
export type TaskTransferDTO = z.infer<typeof taskTransferSchema>;
