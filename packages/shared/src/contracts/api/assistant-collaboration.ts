import { z } from 'zod';
import { SKILL_SELECTION_MAX } from '../../constants/limits.ts';
import { MCP_ASSISTANT_TOOL_PREFIX } from '../../constants/opencode.ts';
import { AssistantToolName, assistantTurnStatusSchema, externalMcpStatusSchema } from '../../enums/assistant.ts';
import { deckStatusSchema } from '../../enums/deck.ts';
import { designStatusSchema } from '../../enums/design.ts';
import { DevelopmentRole, DevelopmentWorkspaceKind, HostSelectionKind } from '../../enums/development.ts';
import { EntityKind } from '../../enums/entity.ts';
import { initiativeStatusSchema } from '../../enums/initiative.ts';
import { knowledgeTurnStatusSchema } from '../../enums/knowledge.ts';
import { scheduleStatusSchema } from '../../enums/schedule.ts';
import { permissionModeSchema } from '../../enums/system.ts';
import { taskDisplayGroupSchema, taskStatusSchema } from '../../enums/task.ts';
import { errorCodeSchema } from '../../errors/codes.ts';
import { sourceDesignTargetSchema, sourceReviewTabSchema } from './assistant-source.ts';
import { workspaceChangesSchema } from './assistant-workbench.ts';
import { attachmentIdsSchema } from './attachments.ts';
import { questionPayloadSchema } from './inbox.ts';
import { skillRefSchema } from './skills.ts';

const key = z.string().trim().min(1);
const businessRefs = [
  z.strictObject({
    kind: z.literal(EntityKind.GitReview),
    id: key,
    tab: sourceReviewTabSchema.optional(),
    findingId: key.optional(),
  }),
  z
    .strictObject({
      kind: z.literal(EntityKind.Design),
      id: key,
      targetKind: sourceDesignTargetSchema.optional(),
      targetId: key.optional(),
    })
    .refine((ref) => !!ref.targetKind === !!ref.targetId, {
      path: ['targetId'],
      message: 'Select both target kind and ID',
    }),
  z.strictObject({ kind: z.literal(EntityKind.Initiative), id: key, itemId: key.optional() }),
  z.strictObject({ kind: z.literal(EntityKind.Batch), id: key, taskId: key.optional() }),
  z.strictObject({ kind: z.literal(EntityKind.Schedule), id: key, runId: key.optional() }),
] as const;
export type BusinessReference = z.infer<(typeof businessRefs)[number]>;

/** 只保存稳定定位，原始结果由服务端在发送时读取。 */
export const workReferenceSchema = z.discriminatedUnion('kind', [
  ...businessRefs,
  z.strictObject({ kind: z.literal(EntityKind.Deck), id: key, slideId: key.optional() }),
  z
    .strictObject({
      kind: z.literal(EntityKind.KnowledgeConversation),
      id: key,
      turnId: key.optional(),
      cite: z.int().positive().optional(),
    })
    .refine((ref) => !ref.cite || !!ref.turnId, { path: ['turnId'], message: 'A citation requires its turn' }),
  z.strictObject({ kind: z.literal(EntityKind.Task), id: key, nodeId: key.optional() }),
  z.strictObject({ kind: z.literal('delegation'), id: key }),
  z.strictObject({ kind: z.literal('todo'), id: key }),
  z.strictObject({ kind: z.literal('note'), id: key }),
]);
export type WorkReference = z.infer<typeof workReferenceSchema>;

export const delegationInputSchema = z.strictObject({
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
const delegationDestinationSchema = z.strictObject({
  projectId: key,
  workspaceId: key.nullable(),
});
const checkout = delegationDestinationSchema.extend({
  directory: key,
  kind: z.enum(DevelopmentWorkspaceKind),
  branch: key.nullable(),
  head: key.nullable(),
});
/** 服务端授权时保存的定位信息。模型工具与管理创建请求都不能指定。 */
const delegationSource = checkout.extend({ revision: key });
export type DelegationSource = z.infer<typeof delegationSource>;
export const delegationChangesSchema = workspaceChangesSchema.extend({
  baseSha: key,
  target: checkout.extend({ projectName: key }).nullable(),
  revision: key.nullable(),
  blocked: z.enum(['unavailable', 'busy', 'conflict', 'scope', 'present']).nullable(),
});
export type DelegationChanges = z.infer<typeof delegationChangesSchema>;
export const applyDelegationSchema = z.strictObject({
  id: key,
  delegationId: key,
  release: z.boolean().optional(),
  target: delegationDestinationSchema.optional(),
  revision: key.optional(),
});
export type ApplyDelegation = z.infer<typeof applyDelegationSchema>;
/** 自动发现的包成为子会话的必读资料，逐级委派时仍须复核最初的发现权限。 */
const delegatedSkillSchema = skillRefSchema.extend({ automatic: z.boolean().optional() });
export type DelegatedSkill = z.infer<typeof delegatedSkillSchema>;

/** 仅 MCP 委派与确认卡携带目标项目、跨项目标记、原消息定位与服务端核实的版本。 */
export const delegationCallSchema = delegationInputSchema.extend({
  sourceSeq: z.int().positive().optional(),
  targetProjectId: key.optional(),
  crossProject: z.boolean().optional(),
  delegationSource: delegationSource.optional(),
  skills: z.array(delegatedSkillSchema).min(1).max(SKILL_SELECTION_MAX).optional(),
  title: key.optional(),
});
export const sessionMessageSchema = z.object({
  id: key,
  peerId: key,
  peerTitle: z.string(),
  projectName: z.string().nullable(),
  outgoing: z.boolean(),
  content: key,
  expectReply: z.boolean(),
  createdAt: z.number(),
});
export type SessionMessageDTO = z.infer<typeof sessionMessageSchema>;

export const delegationSchema = z.object({
  targetProjectId: key.nullable().optional(),
  id: key,
  childId: key,
  goal: key,
  expected: key,
  agent: key,
  role: z.enum(DevelopmentRole),
  directory: key,
  isolated: z.boolean(),
  workspaceId: key.nullable().optional(),
  workspaceReleased: z.boolean().optional(),
  direct: z.boolean().optional(),
  createdAt: z.number(),
  finishedAt: z.number().nullable(),
  outcome: assistantTurnStatusSchema.nullable(),
  problem: z.string().nullable(),
  result: z.string().nullable(),
  removed: z.boolean(),
});
export type DelegationDTO = z.infer<typeof delegationSchema>;
export const applyDelegationResultSchema = z.object({
  appliedFiles: z.array(z.string()),
  released: z.boolean(),
  empty: z.boolean(),
});
export type ApplyDelegationResultDTO = z.infer<typeof applyDelegationResultSchema>;
export const workspaceToolNamesSchema = z.array(key);
export const hostSelectionSchema = z.object({
  id: key,
  kind: z.enum(HostSelectionKind),
  name: key,
  enabled: z.boolean(),
});
export type HostSelection = z.infer<typeof hostSelectionSchema>;
export const mcpSourceSchema = z.enum(['global', 'workspace', 'runtime', 'opencode']);
const availability = {
  available: z.boolean(),
  reason: z.enum(['role', 'parent', 'offline', 'model', 'conflict', 'unavailable', 'denied', 'missing']).optional(),
  conflict: key.optional(),
};
export const hostToolSchema = z.object({
  ...availability,
  name: key,
  description: z.string().optional(),
  parameters: z.array(z.string()).optional(),
  selected: z.boolean(),
});
export type HostToolDTO = z.infer<typeof hostToolSchema>;
export const workspaceToolsSchema = z.object({
  directory: key,
  shared: z.array(z.object({ id: key, title: z.string() })),
  canEnable: z.boolean(),
  hostTools: z.array(hostToolSchema),
  failed: z.array(z.enum(['config', 'mcp', 'tools', 'languages'])),
  unavailableGrants: z.array(key).optional(),
  servers: z.array(
    z.object({
      name: key,
      source: mcpSourceSchema,
      dynamic: z.literal(true).optional(),
      ...availability,
      selected: z.boolean(),
      previousKind: z.enum(['static', 'dynamicMcp']).optional(),
      hostControlled: z.literal(true).optional(),
      status: externalMcpStatusSchema,
      error: z.string().optional(),
      enabled: z.boolean(),
      hasGrant: z.boolean().optional(),
      needsReenable: z.boolean().optional(),
      tools: workspaceToolNamesSchema.optional(),
      allowed: workspaceToolNamesSchema.optional(),
      blocked: z.array(z.object({ tool: key, other: key, reason: z.enum(['conflict', 'list']) })).optional(),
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

const sourceKind = z.enum([
  EntityKind.Task,
  EntityKind.KnowledgeConversation,
  EntityKind.Deck,
  EntityKind.GitReview,
  EntityKind.Design,
  EntityKind.Initiative,
  EntityKind.Batch,
  EntityKind.Schedule,
]);
export type CollaborationSourceKind = z.infer<typeof sourceKind>;
export const collaborationSourceInput = z.object({ kind: sourceKind, id: key });
export const collaborationSourceSchema = z.object({
  conversationId: key,
  seq: z.int().positive().nullable(),
  available: z.boolean(),
});
export const conversationOriginSchema = z.object({ id: key, seq: z.int().positive().optional() });
const summary = collaborationSourceSchema.omit({ available: true }).extend({
  id: key,
  title: z.string(),
  updatedAt: z.number(),
  problem: errorCodeSchema.nullable(),
  inboxIds: z.array(key),
});
// 只有通过助手专用 MCP 调用的独立角色列入协作，外部同名工具不计入。
export function specialistTool(name: string) {
  if (!name.startsWith(MCP_ASSISTANT_TOOL_PREFIX)) return;
  const tool = name.slice(MCP_ASSISTANT_TOOL_PREFIX.length);
  switch (tool) {
    case AssistantToolName.AnalyzeImage:
    case AssistantToolName.ProcessDocument:
    case AssistantToolName.InvestigateDatabase:
      return tool;
  }
}

export const collaborationSchema = z.discriminatedUnion('kind', [
  summary.extend({
    kind: z.literal(EntityKind.GitReview),
    projectId: key,
    permissionMode: permissionModeSchema,
    status: assistantTurnStatusSchema,
    attemptId: key.nullable(),
    processSeq: z.int().positive().optional(),
  }),
  summary.extend({
    kind: z.literal(EntityKind.Design),
    projectId: key.nullable(),
    status: designStatusSchema,
    attemptId: key.nullable(),
  }),
  summary.extend({
    kind: z.literal(EntityKind.Initiative),
    projectId: key,
    status: initiativeStatusSchema,
    attemptId: key.nullable(),
    key,
    done: z.int(),
    total: z.int(),
  }),
  summary.extend({
    kind: z.literal(EntityKind.Batch),
    projectId: key,
    status: taskDisplayGroupSchema,
    key,
    ended: z.int(),
    succeeded: z.int(),
    failed: z.int(),
    review: z.int(),
    total: z.int(),
  }),
  summary.extend({
    kind: z.literal(EntityKind.Schedule),
    projectId: key,
    status: scheduleStatusSchema,
    nextRunAt: z.number().nullable(),
  }),
  summary.extend({
    kind: z.literal('specialist'),
    seq: z.int().positive(),
    status: assistantTurnStatusSchema,
  }),
  summary.extend({
    kind: z.literal(EntityKind.Task),
    status: taskStatusSchema,
    key,
    done: z.int(),
    total: z.int(),
    questions: z.array(
      z.object({ id: key, title: key, nodeId: key.nullable().optional(), payload: questionPayloadSchema.optional() }),
    ),
    projectId: key,
    stage: z.string().nullable(),
  }),
  summary.extend({
    kind: z.literal(EntityKind.KnowledgeConversation),
    status: knowledgeTurnStatusSchema,
    attemptId: key.nullable(),
    projectId: key,
  }),
  summary.extend({
    kind: z.literal(EntityKind.Deck),
    projectId: key.nullable(),
    status: deckStatusSchema,
    attemptId: key.nullable(),
    slides: z.int(),
  }),
  summary.extend({
    kind: z.literal('delegation'),
    targetProjectName: z.string().nullable().optional(),
    status: assistantTurnStatusSchema,
    queuePosition: z.int().positive().nullable(),
    childId: key,
    removed: z.boolean(),
  }),
]);
export type CollaborationDTO = z.infer<typeof collaborationSchema>;
export type BusinessWork = Extract<CollaborationDTO, { kind: BusinessReference['kind'] }>;
export const delegateWorkInputSchema = z.strictObject({
  goal: key,
  expected: key,
  role: z.enum(DevelopmentRole).optional(),
  isolated: z.boolean().optional(),
  material: z.string().optional(),
  attachmentIds: attachmentIdsSchema.optional(),
});
