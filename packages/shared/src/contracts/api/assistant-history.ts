import { z } from 'zod';
import { ASSISTANT_TITLE_MAX_CHARS } from '../../constants/limits.ts';
import { fileDiffSchema } from './git.ts';

const seq = z.number().int().positive();
export const assistantBranchSchema = z.object({
  parentId: z.string(),
  cutoffSeq: seq,
  available: z.boolean(),
});
export const assistantHistoryStateSchema = z.object({
  parent: assistantBranchSchema.nullable(),
  turns: z.array(z.object({ turnId: seq, startSeq: seq, changed: z.boolean() })),
  undone: z.array(z.object({ from: seq, to: seq })),
  redoTurn: seq.nullable(),
  interrupted: z.object({ turnId: seq, direction: z.enum(['undo', 'redo']), path: z.string() }).nullable(),
});
export type AssistantHistoryState = z.infer<typeof assistantHistoryStateSchema>;
export const forkAssistantMessageSchema = z.strictObject({
  id: z.string(),
  seq,
  title: z.string().trim().min(1).max(ASSISTANT_TITLE_MAX_CHARS).optional(),
  isolatedRef: z.string().trim().min(1).optional(),
  fromHistory: z.literal(true).optional(),
});
export type ForkAssistantMessage = z.infer<typeof forkAssistantMessageSchema>;
export const historySelectionSchema = z.strictObject({ id: z.string(), turnId: seq, redo: z.boolean() });
export type HistorySelection = z.infer<typeof historySelectionSchema>;
export const historyPreviewSchema = z.object({
  files: z.array(fileDiffSchema),
  conflicts: z.array(z.string()),
  prompt: z.string(),
  hostSkillNames: z.array(z.string().min(1)).optional(),
  revision: z.string(),
  first: seq,
  last: seq,
  count: seq,
});
export type HistoryPreview = z.infer<typeof historyPreviewSchema>;
export const assistantTurnDiffSchema = z.object({ turnId: seq.nullable(), files: z.array(fileDiffSchema) });
