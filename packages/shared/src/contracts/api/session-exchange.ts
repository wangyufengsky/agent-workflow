import { z } from 'zod';
import {
  SessionMessageKind as M,
  SESSION_MAX_EXCERPTS,
  SESSION_MAX_FILES,
  SESSION_MAX_RELAYS,
  SessionRequestAction,
  SessionRequestStatus,
  SessionWaitMode,
  SessionWaitStatus,
} from '../../enums/session-exchange.ts';
import { conversationRef } from './continuity.ts';
import { followUpViewSchema } from './session-check.ts';

const ref = z.string().min(1).max(160);
const path = z.string().trim().min(1).max(384);
const paths = z.array(path).max(SESSION_MAX_FILES);
const history = z.array(z.int().positive()).max(SESSION_MAX_EXCERPTS);
const sha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const publicText = z.string().trim().min(1).max(4000);
export const sessionScopeSchema = z.object({
  paths,
  returnPaths: paths,
  directories: paths.optional(),
  returnDirectories: paths.optional(),
  history,
  returnHistory: history,
  costLimitUsd: z.number().positive().optional(),
  relayGrantIds: z.array(ref).max(SESSION_MAX_RELAYS).optional(),
  displayName: z.string().trim().min(1).max(80).optional(),
});
export type SessionScope = z.infer<typeof sessionScopeSchema>;
export const grantSessionAccessSchema = conversationRef.extend({
  projectId: ref,
  targetId: ref.optional(),
  commit: sha.optional(),
  ...sessionScopeSchema.partial().shape,
});
export type GrantSessionAccess = z.infer<typeof grantSessionAccessSchema>;
export const sessionAccessSchema = sessionScopeSchema.extend({
  id: ref,
  ownerId: ref,
  projectId: ref,
  projectName: z.string(),
  targetId: ref.nullable(),
  title: z.string(),
  branch: z.string(),
  commit: sha,
  dirty: z.boolean(),
  available: z.boolean(),
  createdAt: z.int(),
});
export type SessionAccessDTO = z.infer<typeof sessionAccessSchema>;
export const sessionContactArgs = z.strictObject({
  grantId: ref,
  goal: publicText,
  expected: z.string().trim().min(1).max(1200),
  title: z.string().trim().min(1).max(120).optional(),
  previousId: ref.optional(),
  notice: z.boolean().optional(),
});
export const sessionContactSchema = conversationRef.extend({
  clientKey: ref,
  ...sessionContactArgs.shape,
  material: publicText.optional(),
});
export const beginSessionContactSchema = grantSessionAccessSchema.extend({
  clientKey: ref,
  goal: publicText,
  expected: sessionContactArgs.shape.expected,
  title: sessionContactArgs.shape.title,
  notice: sessionContactArgs.shape.notice,
  material: publicText.optional(),
});
export type BeginSessionContact = z.infer<typeof beginSessionContactSchema>;
export type SessionContact = z.infer<typeof sessionContactSchema>;
export const contactApprovalSchema = beginSessionContactSchema.omit({ id: true, clientKey: true });
export type ContactApproval = z.infer<typeof contactApprovalSchema>;
export const proposeContactSchema = conversationRef.extend({
  clientKey: ref,
  project: ref,
  selection: z.object({ projectId: ref, targetId: ref.optional() }).optional(),
  approved: contactApprovalSchema.optional(),
  target: ref.optional(),
  grantId: ref.optional(),
  previousId: ref.optional(),
  goal: publicText,
  expected: publicText,
  title: ref.optional(),
  material: publicText.optional(),
  notice: z.boolean().optional(),
});
export const sessionReplyArgs = z.strictObject({
  replyTo: ref,
  kind: z.enum([M.Clarify, M.Supplement, M.Answer, M.Decline]),
  text: publicText,
  unverified: z.string().max(1000).optional(),
});
export const sessionReplySchema = conversationRef.extend({ clientKey: ref, ...sessionReplyArgs.shape });
export type SessionReply = z.infer<typeof sessionReplySchema>;
export const sessionMessageSchema = z.object({
  id: ref,
  requestId: ref,
  seq: z.int(),
  fromId: ref,
  toId: ref,
  kind: z.enum(M),
  replyTo: ref.nullable(),
  text: z.string(),
  unverified: z.string().nullable(),
  createdAt: z.int(),
  late: z.boolean(),
});
export type SessionMessageDTO = z.infer<typeof sessionMessageSchema>;
export const sessionRequestSummary = z.object({
  id: ref,
  rootId: ref,
  previousId: ref.nullable(),
  ownerId: ref,
  targetId: ref,
  grantId: ref,
  sourceSeq: z.int().nullable(),
  goal: z.string(),
  expected: z.string(),
  projectId: ref,
  projectName: z.string(),
  ownerTitle: z.string(),
  targetTitle: z.string(),
  commit: sha,
  branch: z.string(),
  dirty: z.boolean(),
  status: z.enum(SessionRequestStatus),
  createdAt: z.int(),
  updatedAt: z.int(),
  finishedAt: z.int().nullable(),
  problem: z.string().nullable(),
  available: z.boolean(),
  retrievedAt: z.int().nullable().optional(),
  queued: z.boolean(),
  uncertainConversationId: ref.nullable(),
  budgetHeld: z.boolean(),
  costHeld: z.boolean(),
});
export type SessionRequestSummary = z.infer<typeof sessionRequestSummary>;
export const sessionRequestDetail = sessionRequestSummary.extend({
  messages: z.array(sessionMessageSchema),
  autoTurns: z.int(),
  turnLimit: z.int(),
  participants: z.array(ref),
  unknownTurns: z.int(),
  reportedCostUsd: z.number().nonnegative().nullable(),
  unknownCostTurns: z.int(),
  costLimitUsd: z.number().positive().nullable(),
  tokensInput: z.int().nullable(),
  tokensOutput: z.int().nullable(),
  returnHistory: history,
  returnPaths: paths,
  material: z.string().nullable(),
  returnDirectories: paths.optional(),
  citations: z.array(z.object({ path, start: z.int().positive(), end: z.int().positive() })).optional(),
});
export type SessionRequestDTO = z.infer<typeof sessionRequestDetail>;
export const sessionRequestRef = conversationRef.extend({ requestId: ref });
export const sessionRequestChange = sessionRequestRef.extend({ action: z.enum(SessionRequestAction), clientKey: ref });
export const sessionLinkSchema = sessionRequestRef.extend({
  seq: z.int().positive().optional(),
  path: path.optional(),
  start: z.int().positive().optional(),
  lines: z.int().positive().max(100).optional(),
});
export type SessionLink = z.infer<typeof sessionLinkSchema>;
export const sessionWaitArgs = z.strictObject({
  mode: z.enum(SessionWaitMode),
  members: z
    .array(ref)
    .min(1)
    .max(32)
    .optional()
    .describe('Only for any/all. Conversation request IDs only. Omit for time, even for task checks.'),
  delaySeconds: z
    .int()
    .positive()
    .max(366 * 86400)
    .optional(),
  at: z.iso.datetime({ offset: true }).optional(),
  reason: z.string().trim().min(1).max(500),
  resumeInstruction: z.string().trim().min(1).max(2000),
});
export const sessionWaitInput = conversationRef.extend({ clientKey: ref, ...sessionWaitArgs.shape });
export type SessionWaitInput = z.infer<typeof sessionWaitInput>;
export const sessionWaitSchema = z.object({
  id: ref,
  ownerId: ref,
  mode: z.enum(SessionWaitMode),
  members: z.array(ref),
  received: z.int(),
  task: followUpViewSchema.optional(),
  status: z.enum(SessionWaitStatus),
  deadlineAt: z.int().nullable(),
  reason: z.string(),
  resumeInstruction: z.string(),
  createdAt: z.int(),
  endedAt: z.int().nullable(),
  problem: z.string().nullable(),
});
export type SessionWaitDTO = z.infer<typeof sessionWaitSchema>;
export const sessionWaitChange = conversationRef.extend({ waitId: ref, action: z.enum(['continue', 'cancel']) });
export const sessionListSchema = z.object({
  items: z.array(sessionRequestSummary),
  total: z.int(),
  next: z.int().nullable(),
  wait: sessionWaitSchema.nullable(),
  lastWait: sessionWaitSchema.nullable(),
});
export type SessionListDTO = z.infer<typeof sessionListSchema>;
