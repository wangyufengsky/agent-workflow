import { z } from 'zod';

export const terminalRefSchema = z.object({ id: z.string().min(1), terminalId: z.string().min(1) });
export const terminalSizeSchema = z.object({ cols: z.number().int().positive(), rows: z.number().int().positive() });
export const terminalUpdateSchema = terminalRefSchema.extend({
  title: z.string().trim().min(1).optional(),
  size: terminalSizeSchema.optional(),
});
export const assistantTerminalSchema = z.object({
  id: z.string(),
  conversationId: z.string(),
  workspaceId: z.string(),
  title: z.string(),
  /** 终端启动目录。 */
  cwd: z.string(),
  /** 当前可见终端的 shell 进程目录。 */
  currentDirectory: z.string().optional(),
  running: z.boolean(),
  exitCode: z.number().int().nullable(),
});
export type AssistantTerminalDTO = z.infer<typeof assistantTerminalSchema>;
export type TerminalRef = z.infer<typeof terminalRefSchema>;
export type TerminalUpdate = z.infer<typeof terminalUpdateSchema>;
