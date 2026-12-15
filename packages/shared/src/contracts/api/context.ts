export * from './window.ts';

import { z } from 'zod';
import { MAX_BYTES_PER_TOKEN, MIN_BYTES_PER_TOKEN } from '../../context/limits.ts';
import { projectionPieceSchema, windowMeasureSchema } from './window.ts';

const count = z.number().int().nonnegative();
export const summaryFactKind = z.enum(['objective', 'constraint', 'decision', 'fact', 'open', 'next']);
export const summaryCitationSchema = z.strictObject({
  kind: summaryFactKind,
  quote: z.string().min(1).max(600),
  messageId: z.string(),
  partId: z.string(),
  offset: count.optional(),
});
export type SummaryCitation = z.infer<typeof summaryCitationSchema>;
export const summaryManifestSchema = z.object({
  version: z.literal(1),
  root: z.string().nullable(),
  covered: z.array(z.string()).min(1),
  digest: z.string(),
  references: z.array(summaryCitationSchema).min(1).max(24),
});
export type SummaryManifest = z.infer<typeof summaryManifestSchema>;

export const summaryAuditSchema = z.object({
  status: z.enum([
    'queued',
    'generating',
    'generated',
    'applied',
    'rejected',
    'failed',
    'invalidated',
    'native',
    'committed',
  ]),
  model: z.string().nullable(),
  at: count,
  reason: z.string().nullable(),
  first: z.string().nullable(),
  last: z.string().nullable(),
  elapsedMs: count.nullable(),
  before: count.nullable(),
  after: count.nullable(),
  inputTokens: count.nullable(),
  cacheRead: count.nullable().optional(),
  cacheWrite: count.nullable().optional(),
  outputTokens: count.nullable(),
  cost: z.number().nonnegative().nullable(),
});
export type SummaryAudit = z.infer<typeof summaryAuditSchema>;
export const summaryManagementSchema = z.object({
  enabled: z.boolean(),
  preference: z.string().nullable(),
  model: z.string().nullable(),
  events: z.array(summaryAuditSchema),
  references: z.array(summaryCitationSchema),
  checkpoint: z
    .object({
      generation: count,
      through: count,
      parts: count,
      first: z.string().nullable(),
      last: z.string().nullable(),
      stage: z.enum(['building', 'committed', 'applied', 'blocked', 'invalidated']),
      reason: z.string().nullable(),
      requestId: z.string().nullable(),
      writes: count,
      unknown: count,
    })
    .optional(),
  applied: z.boolean(),
  legacy: z.boolean(),
});
export type SummaryManagement = z.infer<typeof summaryManagementSchema>;

export const projectionReceiptSchema = z.object({
  sent: z.array(z.string()),
  folded: z.array(z.string()),
  summarized: z.array(z.string()),
  anchor: z.string().nullable(),
  summaryText: z.string().nullable(),
  appliedDigest: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  protected: z.array(z.string()),
  pieces: z.array(projectionPieceSchema).optional(),
});
export type ProjectionReceipt = z.infer<typeof projectionReceiptSchema>;
export const budgetSnapshotSchema = z.object({
  model: z.string(),
  before: count,
  after: count,
  limit: count.nullable(),
  systemTokens: count,
  toolTokens: count,
  dialogueTokens: count,
  toolOutputTokens: count,
  summaryTokens: count,
  mediaTokens: count,
  externalTokens: count,
  otherTokens: count.optional(),
  outputReserve: count,
  cacheRead: count,
  bytesPerToken: z.number().min(MIN_BYTES_PER_TOKEN).max(MAX_BYTES_PER_TOKEN),
  calibrated: z.boolean(),
  overBudgetWarning: z.boolean(),
  blocked: z.boolean(),
  window: windowMeasureSchema.optional(),
});
export type ContextBudgetSnapshot = z.infer<typeof budgetSnapshotSchema>;
export const contextStatus = z.enum(['kept', 'folded', 'summarized', 'protected', 'archived']);
export const contextDetailSchema = z.object({
  management: summaryManagementSchema.optional(),
  manual: z.enum(['missing', 'offline', 'ready']).optional(),
  budget: budgetSnapshotSchema.nullable(),
  lastSent: budgetSnapshotSchema.nullable().optional(),
  projection: z.array(projectionPieceSchema).optional(),
  reconstructed: z.boolean(),
  historyEstimate: count,
  historyParts: z.object({
    system: count,
    tools: count,
    dialogue: count,
    toolOutput: count,
    summary: count,
    media: count,
  }),
  model: z.string().nullable(),
  limit: count.nullable(),
  measuredInput: count.nullable(),
  cacheRead: count.nullable(),
  compactions: count,
  compactionRequests: count,
  managed: z.boolean(),
  stopped: z.boolean(),
  summary: z.object({ uptoMessageId: z.string(), summaryText: z.string(), updatedAt: count }).nullable(),
  folded: z.array(
    z.object({
      path: z.string(),
      messageId: z.string(),
      partId: z.string(),
      length: count,
      referenceLength: count,
      preview: z.string(),
      truncated: z.boolean(),
    }),
  ),
  messages: z.array(
    z.object({
      id: z.string(),
      role: z.enum(['assistant', 'user']),
      title: z.string(),
      status: contextStatus,
      redacted: z.boolean().optional(),
      sources: z.array(z.string()).optional(),
      sent: z.boolean(),
      tokens: count,
      projectedTokens: count,
      projectedPreview: z.string().optional(),
      preview: z.string(),
      length: count,
      truncated: z.boolean(),
    }),
  ),
});
export type ContextDetailDTO = z.infer<typeof contextDetailSchema>;
