import { DeckMaterialKind } from '@aw/shared';
import { z } from 'zod';

export const newDeckSearchSchema = z.object({
  projectId: z.string().optional(),
  taskId: z.string().optional(),
  artifactVersionId: z.uuid().optional(),
  knowledgeConversationId: z.string().optional(),
  kind: z.enum([DeckMaterialKind.Design, DeckMaterialKind.GitReview]).optional(),
  refId: z.string().min(1).optional(),
});

export type NewDeckSearch = z.infer<typeof newDeckSearchSchema>;
