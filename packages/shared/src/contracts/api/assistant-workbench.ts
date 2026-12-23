import { z } from 'zod';
import { lineRangeSchema } from './attachments.ts';
import { gitStatusSchema } from './git.ts';

export const workspaceReferenceSchema = z.object({
  workspaceId: z.string(),
  path: z.string().min(1),
  version: z.string().regex(/^[a-f0-9]{64}$/),
  lines: lineRangeSchema.optional(),
});
export type WorkspaceReference = z.infer<typeof workspaceReferenceSchema>;

export const workspaceFileSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('text'), content: z.string(), version: z.string() }),
  z.object({ kind: z.literal('large'), size: z.number() }),
  z.object({ kind: z.literal('binary') }),
]);
export type WorkspaceFile = z.infer<typeof workspaceFileSchema>;
export const workspaceChangesSchema = gitStatusSchema.pick({ branch: true, commit: true }).extend({
  files: z.array(
    z.object({
      code: z.string(),
      path: z.string(),
      oldPath: z.string().optional(),
      original: z.boolean(),
      additions: z.number().int().nonnegative().optional(),
      deletions: z.number().int().nonnegative().optional(),
    }),
  ),
});
export type WorkspaceChanges = z.infer<typeof workspaceChangesSchema>;
export const workspaceDiffSideSchema = z.enum(['staged', 'unstaged', 'conflict']);
export type WorkspaceDiffSide = z.infer<typeof workspaceDiffSideSchema>;
export const assistantTodoSchema = z.object({ content: z.string(), status: z.string(), priority: z.string() });
