import { z } from 'zod';

const id = z.string().min(1);
export const sourceReviewTabSchema = z.enum(['overview', 'findings', 'impacts', 'regression']);
export const sourceDesignTargetSchema = z.enum(['section', 'transaction']);
export const assistantSourceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('knowledge'), id, turnId: id, citation: z.number().int().positive().optional() }),
  z.object({ kind: z.literal('question'), id, nodeId: id, questionId: id }),
  z.object({ kind: z.literal('test'), id, attemptId: id, step: z.number().int().nonnegative() }),
  z.object({ kind: z.literal('execution'), id, executionId: id, reportVersion: z.int().positive().optional() }),
  z.object({ kind: z.literal('review'), id, tab: sourceReviewTabSchema, findingId: id.optional() }),
  z.object({
    kind: z.literal('design'),
    id,
    targetKind: sourceDesignTargetSchema,
    targetId: id,
    catalog: z.literal(true).optional(),
  }),
]);
export type AssistantSource = z.infer<typeof assistantSourceSchema>;

export function assistantSourceKey(source: AssistantSource): string {
  const parts: string[] = [source.kind, source.id];
  switch (source.kind) {
    case 'question':
      parts.push(source.nodeId);
      break;
    case 'test':
      parts.push(source.attemptId);
      break;
    case 'execution':
      parts.push(source.executionId);
      break;
    case 'design':
      parts.push(source.targetKind, source.targetId);
      break;
  }
  return JSON.stringify(parts);
}

export const assistantSourceBindingSchema = z.object({
  source: assistantSourceSchema,
  label: z.string(),
  openedAt: z.number(),
});
export type AssistantSourceBinding = z.infer<typeof assistantSourceBindingSchema>;
