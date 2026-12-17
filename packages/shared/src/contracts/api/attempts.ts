import { z } from 'zod';
import { DispatchKind as K } from '../../enums/continuity.ts';
import { entityRefSchema } from '../../enums/entity.ts';
import { permissionDecisionSchema } from '../../enums/inbox.ts';
import { scheduleRunTriggerSchema } from '../../enums/schedule.ts';
import { ReportDisposition } from '../../enums/session-rules.ts';
import { TranscriptEntryKind, transcriptSystemEventSchema } from '../../enums/system.ts';
import { attemptKindSchema, attemptStatusSchema } from '../../enums/task.ts';
import { errorInfoSchema } from '../../errors/codes.ts';
import { chartSpecSchema } from '../chart.ts';
import { designReadEvidenceSchema } from '../design/citation.ts';
import { officeLossSchema } from '../mcp/office-write.ts';
import { checkEvidenceSchema } from './session-check.ts';
import { skillRefSchema } from './skills.ts';

/** `AttemptSummaryDTO` (11 §6): one AI session working for a node, a plan or a review. */
export const attemptSummarySchema = z.object({
  id: z.string(),
  /** Null for development-build debug attempts (M2-09), which belong to no task. */
  taskId: z.string().nullable(),
  nodeId: z.string().nullable(),
  kind: attemptKindSchema,
  seq: z.number(),
  status: attemptStatusSchema,
  /** `provider/model` sent with the prompts; null uses opencode's default. */
  model: z.string().nullable(),
  nudges: z.number(),
  error: errorInfoSchema.nullable(),
  /** Latest `report_progress` line while the attempt is active; kept in memory only (12 §6.8). */
  progress: z.string().nullable(),
  /** 1 = next to get a model slot while `queued` (D186); null otherwise. */
  queuePosition: z.number().int().positive().nullable(),
  startedAt: z.number(),
  endedAt: z.number().nullable(),
});
export type AttemptSummaryDTO = z.infer<typeof attemptSummarySchema>;

export const attemptSchema = attemptSummarySchema.extend({
  directory: z.string(),
  opencodeSessionId: z.string().nullable(),
  tokensInput: z.number().nullable(),
  tokensOutput: z.number().nullable(),
  /** Dollars as opencode reports them; null before any usage and in the offline environment (D181). */
  cost: z.number().nullable(),
});
export type AttemptDTO = z.infer<typeof attemptSchema>;

const entry = { seq: z.number(), ts: z.number() };
const part = { ...entry, partId: z.string() };

/**
 * A streamed text or reasoning line: the characters from `offset` on (D104). Lines written before D104 carry the whole
 * text and no offset, which is the same as offset 0.
 */
const originSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal(K.Schedule),
    ruleId: z.string(),
    runId: z.string(),
    result: z
      .object({
        title: z.string(),
        trigger: scheduleRunTriggerSchema,
        disposition: z.enum(ReportDisposition),
        observation: checkEvidenceSchema,
      })
      .optional(),
  }),
  z.object({ kind: z.literal(K.Result), requestId: z.string() }),
  z.object({ kind: z.literal(K.Resume), waitId: z.string(), requests: z.array(z.string()), reason: z.string() }),
  z.object({ kind: z.literal(K.Delegation), requests: z.array(z.string()) }),
]);
export type AutomaticOrigin = z.infer<typeof originSchema>;

const piece = z.object({ text: z.string(), offset: z.number().int().nonnegative().default(0) });

/**
 * One line of `runs/<taskId>/<attemptId>.jsonl` and of the assistant's `conversations/<id>.jsonl` (10 §3). Streaming
 * text repeats its `partId`; its lines merge in order (`mergePiece`).
 */
export const transcriptEntrySchema = z.discriminatedUnion('kind', [
  z.object({
    ...entry,
    kind: z.literal(TranscriptEntryKind.UserMessage),
    // `attachments`: what an assistant message carried (30 §5), shown under it; the model read them with the text.
    data: z.object({
      text: z.string(),
      attachments: z.array(z.object({ id: z.string(), name: z.string() })).optional(),
      skills: z.array(skillRefSchema).optional(),
    }),
  }),
  z.object({ ...part, kind: z.literal(TranscriptEntryKind.Text), data: piece, origin: originSchema.optional() }),
  z.object({ ...part, kind: z.literal(TranscriptEntryKind.Reasoning), data: piece }),
  z.object({
    ...entry,
    kind: z.literal(TranscriptEntryKind.ToolCall),
    data: z.object({ tool: z.string(), callId: z.string(), input: z.record(z.string(), z.unknown()) }),
  }),
  z.object({ ...entry, kind: z.literal(TranscriptEntryKind.DesignRead), data: designReadEvidenceSchema }),
  z.object({
    ...entry,
    kind: z.literal(TranscriptEntryKind.ToolResult),
    data: z.object({
      tool: z.string(),
      callId: z.string(),
      status: z.enum(['completed', 'error']),
      output: z.string().optional(),
      error: z.string().optional(),
    }),
  }),
  z.object({
    ...entry,
    kind: z.literal(TranscriptEntryKind.Permission),
    data: z.object({ permissionId: z.string(), permission: z.string(), patterns: z.array(z.string()) }),
  }),
  z.object({
    ...entry,
    kind: z.literal(TranscriptEntryKind.PermissionReply),
    data: z.object({
      permissionId: z.string(),
      reply: permissionDecisionSchema,
      automatic: z.boolean(),
      command: z.string().optional(),
      directory: z.string().optional(),
    }),
  }),
  z.object({
    ...entry,
    kind: z.literal(TranscriptEntryKind.System),
    data: z.object({
      event: transcriptSystemEventSchema,
      detail: z.string().optional(),
      skill: skillRefSchema.optional(),
    }),
  }),
  z.object({ ...entry, kind: z.literal(TranscriptEntryKind.Error), data: errorInfoSchema }),
  z.object({
    ...entry,
    kind: z.literal(TranscriptEntryKind.Confirmation),
    sourceSeq: z.int().positive().optional(),
    data: z.object({ confirmationId: z.string() }),
  }),
  /**
   * `path` is relative to the conversation's files directory; `lost`, of a file written from a source, what it lacks
   * of it (39 §7.2).
   */
  z.object({
    ...entry,
    kind: z.literal(TranscriptEntryKind.Attachment),
    data: z.object({ path: z.string(), lost: z.array(officeLossSchema).optional() }),
  }),
  z.object({
    ...entry,
    kind: z.literal(TranscriptEntryKind.EntityRef),
    operationId: z.string().optional(),
    sourceSeq: z.int().positive().optional(),
    data: entityRefSchema,
  }),
  z.object({ ...entry, kind: z.literal(TranscriptEntryKind.Chart), data: z.object({ chart: chartSpecSchema }) }),
]);
export type TranscriptEntry = z.infer<typeof transcriptEntrySchema>;

export const transcriptQuerySchema = z.object({ afterSeq: z.coerce.number().int().min(0).default(0) });

/** `GET /attempts/:id/transcript?afterSeq=` (11 §6). */
export const transcriptPageSchema = z.object({
  entries: z.array(transcriptEntrySchema),
  /** Highest seq in this page (the request's `afterSeq` when empty); pass it as the next `afterSeq`. */
  lastSeq: z.number(),
  /** Lines after this page were already written: read on with `afterSeq = lastSeq`. */
  hasMore: z.boolean(),
  /** The attempt has ended and this page reaches the end of its transcript. */
  done: z.boolean(),
});
export type TranscriptPage = z.infer<typeof transcriptPageSchema>;
