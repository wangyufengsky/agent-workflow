import { z } from 'zod';
import { DevelopmentWorkspaceKind } from '../../enums/development.ts';

export const workspaceActivitySchema = z.object({
  id: z.string(),
  projectId: z.string(),
  kind: z.enum(DevelopmentWorkspaceKind),
  branch: z.string().nullable(),
  directory: z.string(),
  changes: z.number().nullable(),
  terminals: z.number(),
  terminalOwners: z.array(z.string()),
  ownerId: z.string().optional(),
});
export type WorkspaceActivity = z.infer<typeof workspaceActivitySchema>;
