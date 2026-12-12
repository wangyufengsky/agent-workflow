import { z } from 'zod';
import { assistantTurnStatusSchema, externalMcpStatusSchema } from '../../enums/assistant.ts';
import { DevelopmentRole } from '../../enums/development.ts';
import { attachmentIdsSchema } from './attachments.ts';

const key = z.string().trim().min(1);
export const delegationInputSchema = z.object({
  id: key,
  requestId: key,
  goal: key,
  expected: key,
  agentId: key,
  isolated: z.boolean(),
  allowWrite: z.boolean(),
  material: z.string().optional(),
  attachmentIds: attachmentIdsSchema.optional(),
});
export type DelegationInput = z.infer<typeof delegationInputSchema>;
export const delegationSchema = z.object({
  id: key,
  childId: key,
  goal: key,
  expected: key,
  agent: key,
  role: z.enum(DevelopmentRole),
  directory: key,
  createdAt: z.number(),
  finishedAt: z.number().nullable(),
  outcome: assistantTurnStatusSchema.nullable(),
  problem: z.string().nullable(),
  result: z.string().nullable(),
  removed: z.boolean(),
});
export type DelegationDTO = z.infer<typeof delegationSchema>;
export const workspaceToolNamesSchema = z.array(key);
export const workspaceToolsSchema = z.object({
  directory: key,
  shared: z.array(z.object({ id: key, title: z.string() })),
  canEnable: z.boolean(),
  servers: z.array(
    z.object({
      name: key,
      source: z.enum(['global', 'workspace']),
      status: externalMcpStatusSchema,
      error: z.string().optional(),
      enabled: z.boolean(),
      tools: workspaceToolNamesSchema.optional(),
      allowed: workspaceToolNamesSchema.optional(),
    }),
  ),
  languages: z.array(
    z.object({
      id: key,
      root: key,
      status: z.enum(['connected', 'error', 'configured', 'disabled']),
      extensions: z.array(z.string()),
    }),
  ),
});
export type WorkspaceToolsDTO = z.infer<typeof workspaceToolsSchema>;
export const workspaceMcpInputSchema = z.object({
  id: key,
  name: key,
  action: z.enum(['connect', 'disconnect', 'reconnect', 'inspect', 'enable', 'disable']),
});
export const workspaceDiagnosticsSchema = z.object({
  reports: z.array(
    z.object({
      server: key,
      path: key,
      problem: z.string().optional(),
      items: z.array(
        z.object({
          message: z.string(),
          severity: z.enum(['error', 'warning', 'information', 'hint']),
          line: z.number().int().positive(),
          column: z.number().int().positive(),
        }),
      ),
    }),
  ),
});
export type WorkspaceDiagnosticsDTO = z.infer<typeof workspaceDiagnosticsSchema>;
