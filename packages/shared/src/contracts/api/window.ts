import { z } from 'zod';
import { CHECKPOINT_VERSION } from '../../context/limits.ts';

const n = z.number().int().nonnegative();
const id = z.string().min(1);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const indexEntrySchema = z.object({
  seq: n,
  id,
  digest,
  role: z.enum(['user', 'assistant']),
  disposition: z.enum(['pinned', 'receipt', 'history', 'restricted']),
  parts: z.array(z.object({ id, kind: id })),
});
export type WindowIndexEntry = z.infer<typeof indexEntrySchema>;
const anchor = z.object({
  messageId: id,
  partId: id,
  start: n,
  length: n,
  seq: n,
  kind: z.enum(['goal', 'constraint', 'correction', 'fact', 'open', 'native']),
  replaces: n.optional(),
  supersededBy: n.optional(),
});
export type SourceAnchor = z.infer<typeof anchor>;
const action = z.object({
  messageId: id,
  partId: id,
  callId: id,
  tool: id,
  object: z.string(),
  result: z.enum(['completed', 'failed', 'unknown']),
  proof: digest,
  code: z.string(),
  write: z.boolean(),
});
export type ActionReceipt = z.infer<typeof action>;
export const windowCheckpointSchema = z.object({
  version: z.literal(CHECKPOINT_VERSION),
  generation: n,
  parent: n,
  through: n,
  first: id,
  last: id,
  digest,
  counts: z.object({ pinned: n, receipt: n, history: n, restricted: n }),
  parts: n,
  anchors: z.array(anchor),
  actions: z.array(action),
  writes: n,
  failures: n,
  unknown: n,
});
export type WindowCheckpoint = z.infer<typeof windowCheckpointSchema>;
export const progressSchema = z.object({
  intent: id,
  step: z.string(),
  count: n,
  recovered: z.boolean(),
  seen: z.array(digest),
  last: z.string(),
  writes: n,
});
export type ProgressRecord = z.infer<typeof progressSchema>;
// 仅传递发送当时的形态和坐标，历史正文和参数不随回执持久化。
export const projectionPieceSchema = z.object({
  kind: z.enum(['original', 'protected', 'receipt', 'excerpt', 'summary', 'intervention']),
  messageId: id,
  partId: id.optional(),
  tool: id.optional(),
  result: action.shape.result.optional(),
  source: z.boolean().optional(),
  start: n.optional(),
  length: n.optional(),
});
export type ProjectionPiece = z.infer<typeof projectionPieceSchema>;
const groupSize = z.object({ count: n, bytes: n, largest: n });
const toolSizes = z.object({ native: groupSize, aw: groupSize, other: groupSize });
export const windowMeasureSchema = z.object({
  requestId: id,
  intent: id,
  step: id,
  userId: id.optional(),
  delivery: z.enum(['prepared', 'sent', 'blocked']).optional(),
  createdAt: n.optional(),
  sentAt: n.nullable().optional(),
  httpStatus: n.nullable().optional(),
  generation: n,
  first: id.nullable(),
  last: id.nullable(),
  tail: id.nullable(),
  covered: n,
  eligible: n,
  scanned: n,
  parts: n,
  beforeMargin: n,
  stepReserve: n.optional(),
  retained: z.object({ goals: n, constraints: n, corrections: n, other: n, receipts: n, excerptBytes: n }).optional(),
  margin: n,
  target: n,
  band: z.enum(['normal', 'warm', 'compact', 'force', 'emergency', 'manual', 'overflow', 'stalled']),
  bytes: n,
  route: digest.optional(),
  toolDigest: digest,
  toolCount: n,
  toolCountBefore: n,
  toolGroups: z.object({ before: toolSizes, after: toolSizes }).optional(),
  toolTokensBefore: n,
  mode: z.enum(['normal', 'rebuilt', 'minimal', 'degraded', 'blocked']),
  reason: z.string().nullable(),
  recall: z.boolean(),
  attempts: n,
  noProgress: n,
  recovered: z.boolean(),
  writes: n,
  lastAction: z.string().optional(),
});
export type WindowMeasure = z.infer<typeof windowMeasureSchema>;
