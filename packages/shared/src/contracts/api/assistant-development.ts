import { z } from 'zod';
import { modelEffortSchema } from '../../constants/settings.ts';
import { DevelopmentRole, DevelopmentWorkspaceKind, DevelopmentWorkspaceStatus } from '../../enums/development.ts';
import { permissionModeSchema } from '../../enums/system.ts';

const projectId = z.string().min(1);
export const developmentDeliverySchema = z.union([
  z.strictObject({ mode: z.enum(['local', 'commit', 'push']) }),
  z.strictObject({
    mode: z.enum(['merge', 'mergePush']),
    target: z
      .string()
      .trim()
      .min(1)
      .regex(/^[^\s~^:?*[\\]+$/),
  }),
]);
export type DevelopmentDelivery = z.infer<typeof developmentDeliverySchema>;
export const assistantWorkspaceSchema = z.object({
  id: z.uuid(),
  projectId,
  kind: z.enum(DevelopmentWorkspaceKind),
  directory: z.string(),
  branch: z.string().nullable(),
  configSources: z.array(z.string()),
  trusted: z.boolean(),
  baseSha: z.string(),
  status: z.enum(DevelopmentWorkspaceStatus),
  problem: z.string().optional(),
  originalPaths: z.array(z.string()),
});
export type AssistantWorkspaceDTO = z.infer<typeof assistantWorkspaceSchema>;
export const developmentWorkspaceInfoSchema = assistantWorkspaceSchema.extend({
  ignored: z.array(z.string()),
  outputs: z.array(z.string()),
  outputsRevision: z.string().optional(),
  terminalOwners: z.array(z.string()),
  locked: z.boolean(),
  changes: z.array(z.string()),
  commits: z.number(),
  conversations: z.array(z.object({ id: z.string(), title: z.string(), busy: z.boolean() })),
  terminals: z.number(),
});
export type DevelopmentWorkspaceInfo = z.infer<typeof developmentWorkspaceInfoSchema>;
export const developmentProjectSchema = z.object({
  projectId,
  contextPreview: z.string().optional(),
  configSources: z.array(z.string()),
  trusted: z.boolean(),
  directory: z.string(),
  branch: z.string().nullable(),
  commit: z.string().nullable(),
  changes: z.array(z.string()),
  items: z.array(developmentWorkspaceInfoSchema),
});

export const saveDevelopmentAgentSchema = z.strictObject({
  id: z.uuid().optional(),
  name: z.string().trim().min(1),
  description: z.string().trim().min(1),
  role: z.enum(DevelopmentRole),
  prompt: z.string().trim(),
  projectId: projectId.optional(),
  modelPreference: modelEffortSchema.nullable(),
});
export type SaveDevelopmentAgent = z.infer<typeof saveDevelopmentAgentSchema>;
export const developmentAgentIdSchema = z.union([z.enum(DevelopmentRole), z.uuid()]);
export const developmentAgentSchema = saveDevelopmentAgentSchema.extend({
  id: developmentAgentIdSchema,
  builtin: z.boolean(),
  tools: z.array(z.string()),
  builtinSkillNames: z.array(z.string()).optional(),
});
export type DevelopmentAgentDTO = z.infer<typeof developmentAgentSchema>;
export const openDevelopmentConversationSchema = z.strictObject({
  projectId,
  kind: z.enum(DevelopmentWorkspaceKind),
  ref: z.string().trim().min(1).optional(),
  branch: z.string().trim().min(1).optional(),
  workspaceId: z.uuid().optional(),
  sourceId: z.string().min(1).optional(),
  carryContext: z.boolean().optional(),
  changeDraft: z.boolean().optional(),
  agentId: developmentAgentIdSchema.optional(),
  permissionMode: permissionModeSchema.optional(),
  modelPreference: modelEffortSchema.nullable().optional(),
});
export type OpenDevelopmentConversation = z.infer<typeof openDevelopmentConversationSchema>;
