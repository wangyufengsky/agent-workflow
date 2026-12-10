import { z } from 'zod';
import { KNOWLEDGE_EXCERPT_MAX_CHARS } from '../../constants/limits.ts';

export const designCitationInputFields = {
  designId: z.string().min(1),
  sectionId: z.string().min(1),
  contentVersion: z.string().regex(/^[0-9a-f]{64}$/),
};

export const designCitationExcerptSchema = z.string().min(1).max(KNOWLEDGE_EXCERPT_MAX_CHARS);

export const designReadEvidenceSchema = z.object({
  ...designCitationInputFields,
  title: z.string(),
  offset: z.int().nonnegative(),
  inString: z.boolean(),
  endsInKey: z.boolean(),
  skip: z.int().nonnegative(),
  content: z.string(),
});
export type DesignReadEvidence = z.infer<typeof designReadEvidenceSchema>;
