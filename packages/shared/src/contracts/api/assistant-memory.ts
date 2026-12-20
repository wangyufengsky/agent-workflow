import { z } from 'zod';

import { ASSISTANT_MEMORY_MAX_CHARS } from '../../constants/limits.ts';
import { memoryCandidateSourceKindSchema, memoryCandidateStatusSchema } from '../../enums/assistant.ts';

export const assistantMemoryContentSchema = z.string().trim().min(1).max(ASSISTANT_MEMORY_MAX_CHARS);

export const assistantMemoryInputSchema = z.object({
  projectId: z.string().min(1).nullable(),
  content: assistantMemoryContentSchema,
});

export const assistantMemorySchema = assistantMemoryInputSchema.extend({
  id: z.string(),
  sourceConversationId: z.string().nullable(),
  updatedAt: z.number(),
});
export type AssistantMemoryDTO = z.infer<typeof assistantMemorySchema>;

export const memoryCandidateSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  sourceKind: memoryCandidateSourceKindSchema,
  sourceId: z.string(),
  sourceLabel: z.string(),
  content: assistantMemoryContentSchema,
  status: memoryCandidateStatusSchema,
  memoryId: z.string().nullable(),
  createdAt: z.number(),
  resolvedAt: z.number().nullable(),
});
export type MemoryCandidateDTO = z.infer<typeof memoryCandidateSchema>;

export const listMemoryCandidatesQuerySchema = z.object({
  projectId: z.string().min(1).optional(),
  sourceId: z.string().min(1).optional(),
  status: memoryCandidateStatusSchema.optional(),
});
export type ListMemoryCandidatesQuery = z.infer<typeof listMemoryCandidatesQuerySchema>;

export const acceptMemoryCandidateInputSchema = z.object({
  id: z.string(),
  content: assistantMemoryContentSchema.optional(),
});
export type AcceptMemoryCandidateInput = z.infer<typeof acceptMemoryCandidateInputSchema>;
