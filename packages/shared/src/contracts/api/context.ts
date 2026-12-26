import { z } from 'zod';
import { MAX_BYTES_PER_TOKEN, MIN_BYTES_PER_TOKEN } from '../../context/limits.ts';
import { cacheMissReasonSchema } from '../../enums/system.ts';

const count = z.number().int().nonnegative();
const digest = z.string().regex(/^[0-9a-f]{12}$/);
const cacheHitRate = z.number().min(0).max(1).nullable();
export const cacheSummarySchema = z.object({
  requests: count.positive(),
  inputTokens: count,
  cacheRead: count,
  cacheWrite: count,
  cacheHitRate,
  mainReason: cacheMissReasonSchema,
});
export type CacheSummary = z.infer<typeof cacheSummarySchema>;
export const contextCompactionSchema = z.object({
  id: z.string(),
  boundaryMessageId: z.string(),
  summaryText: z.string(),
  model: z.string(),
  trigger: z.enum(['auto', 'manual']),
  tokensBefore: count.nullable(),
  tokensAfter: count.nullable(),
  createdAt: count,
});
export type ContextCompactionDTO = z.infer<typeof contextCompactionSchema>;

export const projectionReceiptSchema = z.object({
  sent: z.array(z.string()),
  folded: z.array(z.string()),
  summarized: z.array(z.string()),
  anchor: z.string().nullable(),
  summaryText: z.string().nullable(),
  protected: z.array(z.string()),
});
export type ProjectionReceipt = z.infer<typeof projectionReceiptSchema>;
// 应用定义与协议包装分开统计。原生、外部缺字段表示没有可用快照，0 表示确认没有可见定义。
export const contextToolSizesSchema = z.object({
  toolCount: count,
  toolBytes: count,
  wrapperBytes: count,
  restrictedToolCount: count.optional(),
  restrictedToolBytes: count.optional(),
  nativeToolBytes: count.optional(),
  externalToolBytes: count.optional(),
});
export type ContextToolSizes = z.infer<typeof contextToolSizesSchema>;
export const budgetSnapshotSchema = z.object({
  toolSizes: contextToolSizesSchema.optional(),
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
  outputReserve: count,
  systemHash: digest.optional(),
  toolsHash: digest.optional(),
  historyPrefixHash: digest.optional(),
  cacheMissReason: cacheMissReasonSchema.optional(),
  inputTokens: count.nullable().optional(),
  cacheRead: count.nullable(),
  cacheWrite: count.nullable().optional(),
  cacheHitRate: cacheHitRate.optional(),
  bytesPerToken: z.number().min(MIN_BYTES_PER_TOKEN).max(MAX_BYTES_PER_TOKEN),
  calibrated: z.boolean(),
  overBudgetWarning: z.boolean(),
  blocked: z.boolean(),
});
export type ContextBudgetSnapshot = z.infer<typeof budgetSnapshotSchema>;
export const contextStatus = z.enum(['kept', 'folded', 'summarized', 'protected', 'archived']);
export const contextDetailSchema = z.object({
  cache: cacheSummarySchema.optional(),
  toolSizes: contextToolSizesSchema.optional(),
  budget: budgetSnapshotSchema.nullable(),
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
      boundaryParts: z.array(z.string()).optional(),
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
