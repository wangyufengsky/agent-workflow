import { z } from 'zod';

export const unifiedSearchQuerySchema = z.object({
  q: z.string().trim().min(1).max(200),
  limit: z.coerce.number().int().min(1).max(20).optional(),
});
export type UnifiedSearchQuery = z.infer<typeof unifiedSearchQuerySchema>;

export const unifiedMemoryHitSchema = z.object({
  id: z.string(),
  projectId: z.string().nullable(),
  snippet: z.string(),
  updatedAt: z.number(),
});
export type UnifiedMemoryHitDTO = z.infer<typeof unifiedMemoryHitSchema>;

export const unifiedKnowledgeHitSchema = z.object({
  conversationId: z.string(),
  projectId: z.string(),
  title: z.string(),
  turnId: z.string().nullable(),
  snippet: z.string(),
  updatedAt: z.number(),
});
export type UnifiedKnowledgeHitDTO = z.infer<typeof unifiedKnowledgeHitSchema>;

export const unifiedDesignHitSchema = z.object({
  designId: z.string(),
  projectId: z.string().nullable(),
  designTitle: z.string(),
  sectionId: z.string().nullable(),
  sectionTitle: z.string().nullable(),
  snippet: z.string(),
  updatedAt: z.number(),
});
export type UnifiedDesignHitDTO = z.infer<typeof unifiedDesignHitSchema>;

export const unifiedSearchResponseSchema = z.object({
  slides: z.array(
    z.object({ deckId: z.string(), slideId: z.string(), deckTitle: z.string(), seq: z.number(), title: z.string() }),
  ),
  nodes: z.array(
    z.object({ taskId: z.string(), nodeId: z.string(), taskKey: z.string(), taskTitle: z.string(), title: z.string() }),
  ),
  memories: z.array(unifiedMemoryHitSchema),
  knowledge: z.array(unifiedKnowledgeHitSchema),
  designs: z.array(unifiedDesignHitSchema),
});
export type UnifiedSearchResponse = z.infer<typeof unifiedSearchResponseSchema>;
