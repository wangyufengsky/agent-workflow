import { z } from 'zod';
import {
  ASSISTANT_CONTEXT_MAX_CHARS,
  ASSISTANT_DELEGATION_BATCH_MAX,
  ASSISTANT_MESSAGE_MAX_CHARS,
  ASSISTANT_TITLE_MAX_CHARS,
} from '../../constants/limits.ts';
import { modelEffortSchema } from '../../constants/settings.ts';
import {
  ASSISTANT_PAGE_PARAMS,
  assistantConfirmationStatusSchema,
  assistantPageSchema,
  assistantTurnEventSchema,
  assistantTurnStatusSchema,
  externalMcpStatusSchema,
} from '../../enums/assistant.ts';
import { permissionDecisionSchema } from '../../enums/inbox.ts';
import { SessionWaitMode } from '../../enums/session-exchange.ts';
import { operationRiskSchema, permissionModeSchema } from '../../enums/system.ts';
import { errorInfoSchema } from '../../errors/codes.ts';
import { assistantCommandSchema } from './assistant-commands.ts';
import {
  assistantWorkspaceSchema,
  developmentAgentIdSchema,
  developmentAgentSchema,
  developmentDeliverySchema,
} from './assistant-development.ts';
import { assistantSourceBindingSchema } from './assistant-source.ts';
import { workspaceReferenceSchema } from './assistant-workbench.ts';
import { attachmentIdsSchema } from './attachments.ts';
import { transcriptEntrySchema } from './attempts.ts';
import { bashGrantSchema } from './inbox.ts';
import { contactApprovalSchema } from './session-exchange.ts';
import { ruleSpecSchema } from './session-rules.ts';
import { assistantSkillIdsSchema } from './skills.ts';

/** A permission request of the assistant's session, answered in the panel (15 §6). Kept in memory, like opencode's. */
export const assistantPermissionRequestSchema = z.object({
  permissionId: z.string(),
  permission: z.string(),
  patterns: z.array(z.string()),
  reason: z.string().optional(),
  bashGrant: bashGrantSchema.nullable().optional(),
});
export type AssistantPermissionRequestDTO = z.infer<typeof assistantPermissionRequestSchema>;

export const assistantTurnSchema = z.object({
  agent: developmentAgentSchema.optional(),
  permissionMode: permissionModeSchema.optional(),
  id: z.number(),
  source: z.enum(['user', 'app']),
  status: assistantTurnStatusSchema,
  endReason: assistantTurnEventSchema.nullable(),
  model: z.string().nullable(),
  variant: z.string().nullable(),
  startedAt: z.number(),
  endedAt: z.number().nullable(),
  elapsedMs: z.number().nullable(),
  tokensInput: z.number().nullable(),
  tokensOutput: z.number().nullable(),
  timeoutMs: z.number(),
});
export type AssistantTurnDTO = z.infer<typeof assistantTurnSchema>;

export const assistantUsageSchema = z.object({
  latest: assistantTurnSchema.nullable(),
  /** 只统计开始记录后的轮次，旧消息历史不会回填。 */
  recordedFrom: z.number().nullable(),
  turns: z.number(),
  unknownTurns: z.number(),
  tokensInput: z.number().nullable(),
  tokensOutput: z.number().nullable(),
});
export type AssistantUsageDTO = z.infer<typeof assistantUsageSchema>;

const assistantActivitySchema = z.object({
  needsAttention: z.boolean(),
  requests: z.array(z.object({ requestId: z.string(), budgetHeld: z.boolean() })),
  uncertain: z.boolean(),
  queued: z.boolean(),
  waiting: z.enum(SessionWaitMode).nullable(),
  deadlineAt: z.number().nullable(),
  ruleCount: z.number().int().nonnegative(),
  nextAt: z.number().nullable(),
  rulePaused: z.boolean(),
});
export type AssistantActivityDTO = z.infer<typeof assistantActivitySchema>;

/** `AssistantConversationDTO` (11 §13): `busy` while the assistant works on a turn. */
export const assistantConversationSchema = z.object({
  activity: assistantActivitySchema.optional(),
  automationPaused: z.boolean().optional(),
  delegationParentId: z.string().optional(),
  delegationActive: z.boolean().optional(),
  writeOwnerId: z.string().optional(),
  workspace: assistantWorkspaceSchema.optional(),
  agent: developmentAgentSchema.optional(),
  sources: z.array(assistantSourceBindingSchema).optional(),
  permissionMode: permissionModeSchema.optional(),
  id: z.string(),
  title: z.string(),
  pinned: z.boolean(),
  archived: z.boolean(),
  modelPreference: modelEffortSchema.nullable(),
  projectId: z.string().nullable(),
  continuation: z
    .object({
      sourceConversationId: z.string(),
      sourceAvailable: z.boolean(),
      cutoffSeq: z.number(),
      createdAt: z.number(),
      handoffKind: z.enum(['summary', 'recent']),
      attachmentIds: attachmentIdsSchema,
      draftText: z.string().nullable(),
      consumedAt: z.number().nullable(),
    })
    .nullable(),
  busy: z.boolean(),
  /** The turn waits for a model slot (D186): 1 = next; null when not queued. */
  queuePosition: z.number().int().positive().nullable(),
  pendingPermissions: z.array(assistantPermissionRequestSchema),
  pendingConfirmationIds: z.array(z.string()),
  usage: assistantUsageSchema,
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type AssistantConversationDTO = z.infer<typeof assistantConversationSchema>;

/**
 * A page and the ids it is about: where the user is (sent with each message) and what `open_page` opens. Each page
 * needs its `ASSISTANT_PAGE_PARAMS`; on the task page `nodeId` is the selected step.
 */
export const assistantPageRefSchema = z
  .object({
    page: assistantPageSchema,
    params: z
      .strictObject({
        taskId: z.string().min(1).optional(),
        nodeId: z.string().min(1).optional(),
        artifactVersionId: z.uuid().optional(),
        testExecutionId: z.string().min(1).max(160).optional(),
        projectId: z.string().min(1).optional(),
        workflowKey: z.string().min(1).optional(),
        knowledgeConversationId: z.string().min(1).optional(),
        deckId: z.string().min(1).optional(),
        designId: z.string().min(1).optional(),
        /** On a PPT's workspace: the selected page. */
        slideId: z.string().min(1).optional(),
        batchId: z.string().min(1).optional(),
        scheduleId: z.string().min(1).optional(),
        initiativeId: z.string().min(1).optional(),
        templateKey: z.string().min(1).optional(),
        gitReviewId: z.string().min(1).optional(),
        /** On a team member's page: the member's main email. */
        teamMember: z.string().min(1).optional(),
      })
      .default({}),
  })
  .superRefine(({ page, params }, ctx) => {
    for (const param of ASSISTANT_PAGE_PARAMS[page]) {
      if (params[param] === undefined) {
        ctx.addIssue({ code: 'custom', path: ['params', param], message: `${page} needs ${param}` });
      }
    }
  });
export type AssistantPageRef = z.infer<typeof assistantPageRefSchema>;

/** 用户明确选择的文字；页面仅为来源说明，不表示内容可信或仍然最新。 */
const assistantContextSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('task'),
    taskId: z.string().min(1),
    nodeId: z.string().min(1).optional(),
  }),
  z.strictObject({
    kind: z.literal('selection'),
    text: z.string().trim().min(1).max(ASSISTANT_CONTEXT_MAX_CHARS),
    page: assistantPageRefSchema,
  }),
]);
export const snapshotAssistantContextRequestSchema = z.strictObject({ source: assistantContextSourceSchema });
export type SnapshotAssistantContextRequest = z.infer<typeof snapshotAssistantContextRequestSchema>;

export const updateConversationRequestSchema = z.strictObject({
  agentId: developmentAgentIdSchema.optional(),
  id: z.string(),
  title: z.string().trim().min(1).max(ASSISTANT_TITLE_MAX_CHARS).optional(),
  pinned: z.boolean().optional(),
  archived: z.boolean().optional(),
  modelPreference: modelEffortSchema.nullable().optional(),
});
export type UpdateConversationRequest = z.infer<typeof updateConversationRequestSchema>;

export const createConversationRequestSchema = z.object({
  modelPreference: modelEffortSchema.nullable().optional(),
  permissionMode: permissionModeSchema.optional(),
  title: z.string().trim().min(1).optional(),
  projectId: z.string().min(1).nullable().optional(),
});

import { followUpSchema } from './session-check.ts';
export const sendAssistantMessageRequestSchema = z
  .object({
    followUp: followUpSchema.optional(),
    delivery: developmentDeliverySchema.optional(),
    delegationId: z.string().min(1).optional(),
    delegationSummaryIds: z
      .array(z.string().min(1))
      .min(1)
      .max(ASSISTANT_DELEGATION_BATCH_MAX)
      .refine((ids) => new Set(ids).size === ids.length)
      .optional(),
    workspaceFiles: z.array(workspaceReferenceSchema).optional(),
    command: assistantCommandSchema.optional(),
    skillIds: assistantSkillIdsSchema.optional(),
    id: z.string(),
    text: z.string().trim().min(1).max(ASSISTANT_MESSAGE_MAX_CHARS),
    context: assistantPageRefSchema,
    /** Files attached to the message (30); the rest of the conversation can read them. */
    attachmentIds: attachmentIdsSchema.optional(),
  })
  .refine(
    (input) =>
      !input.delegationSummaryIds ||
      !(
        input.followUp ||
        input.delegationId ||
        input.delivery ||
        input.command ||
        input.workspaceFiles?.length ||
        input.attachmentIds?.length ||
        input.skillIds?.length
      ),
    'Delegation summaries cannot include commands, attachments, skills or delivery instructions',
  );
export type SendAssistantMessageRequest = z.infer<typeof sendAssistantMessageRequestSchema>;

export const replyAssistantPermissionRequestSchema = z.object({
  id: z.string(),
  permissionId: z.string(),
  reply: permissionDecisionSchema,
});

/** What the backend did with a confirmed call: the operation's output or its error. */
export const assistantConfirmationResultSchema = z.discriminatedUnion('ok', [
  // 旧版 void 结果序列化后没有 output；读出时统一为可持久化的 null。
  z.object({ ok: z.literal(true), output: z.unknown().default(null) }),
  z.object({ ok: z.literal(false), error: errorInfoSchema }),
]);
export type AssistantConfirmationResult = z.infer<typeof assistantConfirmationResultSchema>;

/** `assistant_confirmations` row (10 §4) with the operation's title key and risk for the card. */
export const assistantConfirmationSchema = z.object({
  id: z.string(),
  conversationId: z.string(),
  operationId: z.string(),
  /** Copy key of the operation title (web/src/copy). */
  title: z.string(),
  risk: operationRiskSchema,
  /** The parsed input the operation will run with (never holds credentials, D28). */
  input: z.record(z.string(), z.unknown()),
  status: assistantConfirmationStatusSchema,
  result: assistantConfirmationResultSchema.nullable(),
  /** 仅本次调用在当前服务进程中执行时返回。 */
  executing: z.literal(true).optional(),
  /** 本次确认创建的协作对象 ID。对象已提交不表示已收到完整回执。 */
  producedId: z.string().optional(),
  createdAt: z.number(),
  resolvedAt: z.number().nullable(),
});
export type AssistantConfirmationDTO = z.infer<typeof assistantConfirmationSchema>;

export const confirmAssistantCallRequestSchema = z.object({
  ruleSpec: ruleSpecSchema.optional(),
  expectedZone: z.string().min(1).max(120).optional(),
  contact: contactApprovalSchema.optional(),
  id: z.string(),
  /** Also add the operation to `assistant.alwaysAllow`; write risk only (D27). */
  alwaysAllow: z.boolean().optional(),
});

/** An MCP server of the user's own opencode configuration (calendar and the like) the assistant can use (28 §4). */
export const externalMcpServerSchema = z.object({
  name: z.string(),
  status: externalMcpStatusSchema,
  /** Why it failed, as opencode tells it; null unless failed. */
  error: z.string().nullable(),
});
export type ExternalMcpServerDTO = z.infer<typeof externalMcpServerSchema>;

/** A file the assistant wrote in `files/<conversationId>/`; `path` is relative to that directory. */
export const assistantFileSchema = z.object({
  path: z.string(),
  absolutePath: z.string(),
  size: z.number(),
  modifiedAt: z.number(),
});
export type AssistantFileDTO = z.infer<typeof assistantFileSchema>;

export const assistantHistoryQuerySchema = z.object({ before: z.coerce.number().int().positive().optional() });
export const assistantHistoryPageSchema = z.object({
  entries: z.array(transcriptEntrySchema),
  lastSeq: z.number().int().nonnegative(),
  before: z.number().int().positive().nullable(),
});
export type AssistantHistoryPage = z.infer<typeof assistantHistoryPageSchema>;
