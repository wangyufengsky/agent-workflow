import { isDeepStrictEqual } from 'node:util';
import {
  AppError,
  budgetSnapshotSchema,
  CacheMissReason,
  type CacheSummary,
  type ContextBudgetSnapshot,
  ErrorCode,
  type ProjectionReceipt,
  projectionReceiptSchema,
} from '@aw/shared';
import { cacheUsage } from '@aw/shared/context';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { parseInput } from '../../core/http/errors.ts';
import { hasToken } from '../../core/http/mcp-endpoint.ts';
import type { Logger } from '../../core/logger.ts';
import type { ContextCompactions } from './opencode.compaction.ts';
import { canUseNative, failureReason } from './opencode.compaction-errors.ts';
import { OPENCODE_CONTEXT_PATH } from './opencode.config.ts';
import { type ContextOwner, ownerLog } from './opencode.context-owner.ts';
import type { OpencodeEvent, OpencodeEventType } from './opencode.events.ts';
import type { ToolMeter } from './opencode.tool-meter.ts';

const directoryQuery = z.object({ directory: z.string().min(1), sessionId: z.string().optional() });
const scopeQuery = directoryQuery.extend({
  model: z.string().optional(),
  disabled: z
    .string()
    .transform((value) => value.split(','))
    .optional(),
});
const editEvent = z.object({
  sessionId: z.string(),
  directory: z.string(),
  callId: z.string(),
  phase: z.enum(['before', 'after']),
  paths: z.array(z.string()),
});
const report = budgetSnapshotSchema.omit({ blocked: true }).extend({
  receipt: projectionReceiptSchema,
  userId: z.string().optional(),
  cacheReplyId: z.string().optional(),
  directory: z.string(),
  ownerId: z.string(),
  sessionId: z.string(),
});
const compactRequest = directoryQuery.extend({
  sessionId: z.string().min(1),
  ownerId: z.string().min(1),
  model: z.string().min(1),
});

type Snapshot = ContextBudgetSnapshot & {
  receipt: ProjectionReceipt;
  ownerId: string;
  kind: ContextOwner['kind'];
  userId?: string | undefined;
};
type CacheSample = ReturnType<typeof cacheUsage> & {
  sessionId: string;
  ownerId: string;
  kind: ContextOwner['kind'];
  at: number;
  reason: CacheMissReason;
};

/** 汇总按 token 加权。首问和稳定请求不能掩盖实际发生过的前缀变化。 */
function summarize(samples: CacheSample[]): CacheSummary | undefined {
  if (!samples.length) return;
  let input = 0,
    read = 0,
    write = 0;
  const counts = new Map<CacheMissReason, number>();
  let mainReason: CacheMissReason = CacheMissReason.FirstTurn;
  let most = 0;
  for (const sample of samples) {
    input += sample.inputTokens;
    read += sample.cacheRead;
    write += sample.cacheWrite;
    const { reason } = sample;
    if (reason === CacheMissReason.FirstTurn) continue;
    if (reason === CacheMissReason.Stable) {
      if (!most) mainReason = reason;
      continue;
    }
    const count = (counts.get(reason) ?? 0) + 1;
    counts.set(reason, count);
    if (count >= most) {
      most = count;
      mainReason = reason;
    }
  }
  return { requests: samples.length, ...cacheUsage(input, read, write), mainReason };
}

export function createBudgetSnapshots() {
  const values = new Map<string, Snapshot>();
  // 保留最近的完成账单，不持有正文、工具定义、提示缓存键或凭据。
  const samples = new Map<string, CacheSample>();
  return {
    get: (id: string) => values.get(id),
    delete: (id: string) => values.delete(id),
    forget(id: string) {
      values.delete(id);
      for (const [key, sample] of samples) if (sample.sessionId === id) samples.delete(key);
    },
    complete(event: Extract<OpencodeEvent, { type: typeof OpencodeEventType.Message }>, at: number) {
      const { sessionId, messageId, parentMessageId, bill } = event;
      const current = values.get(sessionId);
      if (
        !bill ||
        !current?.cacheMissReason ||
        current.blocked ||
        !parentMessageId ||
        current.userId !== parentMessageId ||
        current.model !== bill.model ||
        current.inputTokens !== null ||
        samples.has(messageId)
      )
        return;
      Object.assign(current, bill.usage);
      samples.set(messageId, {
        sessionId,
        ownerId: current.ownerId,
        kind: current.kind,
        at,
        reason: current.cacheMissReason,
        ...bill.usage,
      });
      const oldest = samples.keys().next().value;
      if (samples.size > 256 && oldest !== undefined) samples.delete(oldest);
    },
    sessionCache: (sessionId: string, ownerId: string) =>
      summarize([...samples.values()].filter((s) => s.sessionId === sessionId && s.ownerId === ownerId)),
    assistantCache: (start: number, end: number) =>
      summarize([...samples.values()].filter((s) => s.kind === 'assistant' && s.at >= start && s.at < end)),
    set(id: string, data: Snapshot) {
      values.delete(id);
      values.set(id, data);
      const oldest = values.keys().next().value;
      if (values.size > 64 && oldest !== undefined) values.delete(oldest);
    },
  };
}

type ContextRoutes = {
  edit(owner: ContextOwner, event: z.infer<typeof editEvent>): Promise<void>;
  snapshots: ReturnType<typeof createBudgetSnapshots>;
  manage(owner: ContextOwner, sessionId: string, model: string, nativeReason?: string): void;
  token: string;
  enabled(): boolean;
  directoryManaged(path: string): boolean;
  owner(sessionId: string, directory: string): ContextOwner | undefined;
  block(owner: ContextOwner, sessionId: string): void;
  compactions: ContextCompactions;
  signal(owner: ContextOwner, sessionId: string): AbortSignal | undefined;
  toolBytes: ToolMeter;
  log: Logger;
};

/** 插件在抛错前等待登记完成，idle/error 不再通过错误文案猜测阻断原因。 */
function recordBudget(deps: ContextRoutes, body: unknown) {
  const { directory, receipt, userId, cacheReplyId, inputTokens, cacheRead, cacheWrite, cacheHitRate, ...data } =
    parseInput(report, body);
  const owner = deps.owner(data.sessionId, directory);
  if (!owner || owner.id !== data.ownerId) return { blocked: true };
  // 开关可在消息转换与最后一次预算检查之间关闭。
  const enabled = deps.enabled();
  const effective = enabled ? data.after : data.before;
  const overBudgetWarning = data.limit !== null && effective > data.limit;
  const blocked = owner.kind === 'attempt' && !enabled && overBudgetWarning;
  if (enabled) deps.manage(owner, data.sessionId, data.model);
  const signal = deps.signal(owner, data.sessionId);
  if (signal) deps.compactions.resuming.delete(signal);
  // 发送前上报的是上一次已完成回复的用量。本次请求的账单只由匹配的结束事件填写。
  deps.snapshots.set(data.sessionId, {
    ...data,
    receipt,
    kind: owner.kind,
    userId,
    overBudgetWarning,
    blocked,
    inputTokens: null,
    cacheRead: null,
    cacheWrite: null,
    cacheHitRate: null,
  });
  if (blocked) deps.block(owner, data.sessionId);
  deps.log.info(
    {
      ...data,
      ...ownerLog(owner),
      effective,
      overBudgetWarning,
      blocked,
      ...(cacheReplyId && { previousUsage: { cacheReplyId, inputTokens, cacheRead, cacheWrite, cacheHitRate } }),
    },
    'context budget',
  );
  return { blocked };
}

export function registerContextRoutes(server: FastifyInstance, deps: ContextRoutes): void {
  server.register(
    async (routes) => {
      routes.addHook('onRequest', async (req) => {
        if (!hasToken(req, deps.token)) throw new AppError(ErrorCode.Unauthorized, 'Invalid bridge token');
      });
      routes.post('/edits', async (req, reply) => {
        const data = parseInput(editEvent, req.body);
        const owner = deps.owner(data.sessionId, data.directory);
        if (owner?.kind !== 'assistant')
          throw new AppError(ErrorCode.McpToolNotAllowed, 'No active conversation for file edit');
        await deps.edit(owner, data);
        return reply.code(204).send();
      });
      routes.get('/scope', async (req) => {
        const { directory, sessionId, model, disabled } = parseInput(scopeQuery, req.query);
        if (!sessionId) {
          const managed = deps.directoryManaged(directory);
          return { enabled: managed && deps.enabled(), managed };
        }
        const native = deps.compactions.nativeOwner(sessionId, directory);
        const owner = native ?? deps.owner(sessionId, directory);
        if (!owner) return { enabled: false, ownerId: null };
        const enabled = !native && deps.enabled();
        const signal = enabled && deps.signal(owner, sessionId);
        const row = deps.compactions.latest(sessionId, owner);
        const measure = !native && (enabled || owner.kind === 'attempt' || row?.trigger === 'manual');
        const { recallTool, toolDigests, ...sizes } = measure
          ? await deps.toolBytes({ owner, directory, sessionId, model, disabled })
          : { recallTool: undefined, toolDigests: undefined };
        const previous = deps.snapshots.get(sessionId);
        // 插件单独重启时，只有同一窗口和同一份工具计量才能复用旧账单。回复是否匹配由持有历史的插件判断。
        const lastToolInput =
          previous &&
          !previous.blocked &&
          previous.ownerId === owner.id &&
          previous.model === model &&
          previous.receipt.anchor === (row?.boundaryMessageId ?? null) &&
          previous.toolSizes?.nativeToolBytes !== undefined &&
          isDeepStrictEqual(previous.toolSizes, sizes)
            ? previous.receipt.sent.at(-1)
            : undefined;
        return {
          enabled,
          ...(native && { native: true }),
          ...(signal && deps.compactions.resuming.has(signal) && { resuming: true }),
          kind: owner.kind,
          ownerId: owner.id,
          toolDigests,
          ...sizes,
          lastToolInput,
          recallTool: enabled ? recallTool : undefined,
          ...(row &&
            (enabled || native || row.trigger === 'manual') && {
              compaction: {
                id: row.id,
                boundaryMessageId: row.boundaryMessageId,
                summaryText: row.summaryText,
                createdAt: row.createdAt,
              },
            }),
        };
      });
      routes.post('/compact', async (req) => {
        const { sessionId, directory, model, ownerId } = parseInput(compactRequest, req.body);
        const owner = deps.owner(sessionId, directory);
        const parentSignal = owner && deps.signal(owner, sessionId);
        if (!deps.enabled() || !owner || owner.id !== ownerId || !parentSignal)
          throw new AppError(ErrorCode.McpToolNotAllowed, 'No active owner for compaction');
        try {
          return await deps.compactions.compact({ sessionId, directory, model, owner, parentSignal, trigger: 'auto' });
        } catch (error) {
          if (!canUseNative(error) || parentSignal.aborted || !deps.enabled()) throw error;
          // 与预算阻断一样，先登记再让插件退出，不能靠 UnknownError 的字符串或事件顺序判断。
          const reason = failureReason(error);
          deps.manage(owner, sessionId, model, reason);
          throw new AppError(ErrorCode.OpencodeRequestFailed, reason);
        }
      });
      routes.post('/budget', async (req) => recordBudget(deps, req.body));
    },
    { prefix: OPENCODE_CONTEXT_PATH },
  );
}
