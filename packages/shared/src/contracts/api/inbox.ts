import { z } from 'zod';
import { LIST_PAGE_DEFAULT, LIST_PAGE_MAX } from '../../constants/limits.ts';
import { InboxKind, inboxStatusSchema, permissionDecisionSchema } from '../../enums/inbox.ts';
import { taskFailedPhaseSchema } from '../../enums/task.ts';
import { errorInfoSchema } from '../../errors/codes.ts';

// Payload (what the item asks) and response (what the user decided) per kind (10 §inbox_items).

const modelQuestionSchema = z.object({
  question: z.string(),
  options: z.array(z.string()).optional(),
  blocking: z.boolean(),
  defaultAssumption: z.string().optional(),
});
export const questionPayloadSchema = z.union([
  modelQuestionSchema,
  z.object({ continueDesign: z.literal(true), blocking: z.literal(true) }),
]);
export type QuestionPayload = z.infer<typeof questionPayloadSchema>;
export const questionAnswerSchema = z.object({ answer: z.string().trim().min(1) });
/** The model went on with its own assumption; recorded without asking (`ask_on_uncertainty` off). */
export const questionAssumedSchema = z.object({ assumed: z.literal(true), value: z.string() });
export const questionResponseSchema = z.union([questionAnswerSchema, questionAssumedSchema]);

export const bashGrantSchema = z.object({
  command: z.string(),
  directory: z.string(),
  relativeDirectory: z.string(),
  fingerprint: z.string(),
});
export type BashGrant = z.infer<typeof bashGrantSchema>;

export const permissionPayloadSchema = z.object({
  opencodePermissionId: z.string(),
  sessionId: z.string(),
  /** Session directory; opencode's reply needs it. */
  directory: z.string(),
  /** opencode permission type, e.g. `bash`, `webfetch`. */
  permission: z.string(),
  /** OpenCode 报告的子命令，精确授权另外核对完整的工具参数。 */
  patterns: z.array(z.string()),
  reason: z.string().optional(),
  bashGrant: bashGrantSchema.nullable().optional(),
  projectGrantAvailable: z.boolean().optional(),
});
export type PermissionPayload = z.infer<typeof permissionPayloadSchema>;
export const permissionResponseSchema = z.object({
  decision: permissionDecisionSchema,
  scope: z.enum(['task', 'project']).optional(),
});

export const acceptancePayloadSchema = z.object({});
export const acceptanceResponseSchema = z.object({
  accepted: z.boolean(),
  /** Required when rejecting: it is sent to the next attempt as feedback. */
  feedback: z.string().trim().min(1).optional(),
});
export type AcceptanceResponse = z.infer<typeof acceptanceResponseSchema>;

export const planPayloadSchema = z.object({ planId: z.string(), version: z.number() });
export const planResponseSchema = z.union([
  z.object({ confirmed: z.literal(true) }),
  z.object({ replanFeedback: z.string().trim().min(1) }),
]);
export type PlanResponse = z.infer<typeof planResponseSchema>;

export const failurePayloadSchema = z.object({ phase: taskFailedPhaseSchema, error: errorInfoSchema });
export const FailureAction = {
  Retry: 'retry',
  Cancel: 'cancel',
} as const;
export type FailureAction = (typeof FailureAction)[keyof typeof FailureAction];
export const failureResponseSchema = z.object({ action: z.enum(FailureAction) });

export const deliveryPayloadSchema = z.object({});
export const deliveryResponseSchema = z.object({ deliveryId: z.string() });

/** The run's error; the item's title is the schedule's (22 §5). */
export const scheduleFailurePayloadSchema = z.object({ scheduleId: z.string(), error: errorInfoSchema });
/** Closed by resuming the schedule. */
export const scheduleFailureResponseSchema = z.object({ resumed: z.literal(true) });

const base = {
  id: z.string(),
  status: inboxStatusSchema,
  taskId: z.string().nullable(),
  nodeId: z.string().nullable(),
  attemptId: z.string().nullable(),
  /** Short plain description (question text, permission pattern, step or task title); cards word the rest. */
  title: z.string(),
  createdAt: z.number(),
  resolvedAt: z.number().nullable(),
};
const item = <K extends InboxKind, P extends z.ZodType, R extends z.ZodType>(kind: K, payload: P, response: R) =>
  z.object({ ...base, kind: z.literal(kind), payload, response: response.nullable() });

export const inboxQuestionSchema = item(InboxKind.Question, questionPayloadSchema, questionResponseSchema);

/** `InboxItemDTO` (11 §7). */
export const inboxItemSchema = z.discriminatedUnion('kind', [
  inboxQuestionSchema,
  item(InboxKind.Permission, permissionPayloadSchema, permissionResponseSchema),
  item(InboxKind.Acceptance, acceptancePayloadSchema, acceptanceResponseSchema),
  item(InboxKind.Plan, planPayloadSchema, planResponseSchema),
  item(InboxKind.Failure, failurePayloadSchema, failureResponseSchema),
  item(InboxKind.Delivery, deliveryPayloadSchema, deliveryResponseSchema),
  item(InboxKind.ScheduleFailure, scheduleFailurePayloadSchema, scheduleFailureResponseSchema),
]);
export type InboxItemDTO = z.infer<typeof inboxItemSchema>;
export type InboxItemOf<K extends InboxKind> = Extract<InboxItemDTO, { kind: K }>;

/** What a user may send to `POST /inbox/:id/resolve`; checked against the item's kind by the service. */
export const inboxResolveResponseSchema = z.union([
  questionAnswerSchema,
  permissionResponseSchema,
  acceptanceResponseSchema,
  planResponseSchema,
  failureResponseSchema,
]);

/** Opaque to clients: where the previous page ended (`<createdAt>.<id>` of its last item). */
export const inboxCursorSchema = z.string().regex(/^\d+\.[0-9a-f-]+$/);

export const listInboxQuerySchema = z.object({
  status: inboxStatusSchema.optional(),
  taskId: z.string().optional(),
  attemptId: z.string().optional(),
  /** true: only `BLOCKING_INBOX_KINDS`; false: only the others (deliveries); absent: all (D119). */
  blocking: z.union([z.boolean(), z.stringbool()]).optional(),
  limit: z.coerce.number().int().min(1).max(LIST_PAGE_MAX).default(LIST_PAGE_DEFAULT),
  cursor: inboxCursorSchema.optional(),
});
export type ListInboxQuery = z.infer<typeof listInboxQuerySchema>;
