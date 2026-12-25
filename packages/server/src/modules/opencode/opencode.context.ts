import { isDeepStrictEqual } from 'node:util';
import {
  AppError,
  budgetSnapshotSchema,
  type ContextBudgetSnapshot,
  ErrorCode,
  type ProjectionReceipt,
  projectionReceiptSchema,
} from '@aw/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { parseInput } from '../../core/http/errors.ts';
import { hasToken } from '../../core/http/mcp-endpoint.ts';
import type { Logger } from '../../core/logger.ts';
import type { ContextCompactions } from './opencode.compaction.ts';
import { canUseNative, failureReason } from './opencode.compaction-errors.ts';
import { OPENCODE_CONTEXT_PATH } from './opencode.config.ts';
import { type ContextOwner, ownerLog } from './opencode.context-owner.ts';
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
  directory: z.string(),
  ownerId: z.string(),
  sessionId: z.string(),
});
const compactRequest = directoryQuery.extend({
  sessionId: z.string().min(1),
  ownerId: z.string().min(1),
  model: z.string().min(1),
});

export function createBudgetSnapshots() {
  const values = new Map<string, ContextBudgetSnapshot & { receipt: ProjectionReceipt; ownerId: string }>();
  return {
    get: (id: string) => values.get(id),
    delete: (id: string) => values.delete(id),
    set(id: string, data: ContextBudgetSnapshot & { receipt: ProjectionReceipt; ownerId: string }) {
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
  const { directory, receipt, ...data } = parseInput(report, body);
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
  deps.snapshots.set(data.sessionId, { ...data, receipt, overBudgetWarning, blocked });
  if (blocked) deps.block(owner, data.sessionId);
  deps.log.info({ ...data, ...ownerLog(owner), effective, overBudgetWarning, blocked }, 'context budget');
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
        const { recallTool, ...sizes } = measure
          ? await deps.toolBytes({ owner, directory, sessionId, model, disabled })
          : { recallTool: undefined };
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
