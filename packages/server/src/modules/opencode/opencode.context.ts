import {
  AppError,
  budgetSnapshotSchema,
  type ContextBudgetSnapshot,
  ErrorCode,
  type ProjectionReceipt,
  projectionReceiptSchema,
} from '@aw/shared';
import { WARM_RATIO } from '@aw/shared/context';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { parseInput } from '../../core/http/errors.ts';
import { hasToken } from '../../core/http/mcp-endpoint.ts';
import type { Logger } from '../../core/logger.ts';
import { OPENCODE_CONTEXT_PATH } from './opencode.config.ts';
import { type ContextOwner, ownerLog } from './opencode.context-owner.ts';
import type { createContextSummaries } from './opencode.summaries.ts';
import { pageInput, pageKey } from './opencode.window-pages.ts';
import { reservation, type WindowStore } from './opencode.window-store.ts';

const directoryQuery = z.object({ directory: z.string().min(1), sessionId: z.string().optional() });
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
  requestId: z.string().min(1).optional(),
  summary: z
    .object({ uptoMessageId: z.string().min(1), source: z.string().min(1), model: z.string().min(1) })
    .optional(),
});

export function createBudgetSnapshots() {
  const values = new Map<string, ContextBudgetSnapshot & { receipt: ProjectionReceipt; ownerId: string }>();
  return {
    // 只有正在发送的请求可以确认。持久的 prepared 记录仍供重启后核对。
    pending: new Map<string, z.infer<typeof reservation>>(),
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

/** 插件在抛错前等待登记完成，idle/error 不再通过错误文案猜测阻断原因。 */
export function registerContextRoutes(
  server: FastifyInstance,
  deps: {
    recallTool(owner: ContextOwner, sessionId: string, directory: string): Promise<string | undefined>;
    edit(owner: ContextOwner, event: z.infer<typeof editEvent>): Promise<void>;
    windows: WindowStore;
    retainsSession(sessionId: string): boolean;
    permittedTools(owner: ContextOwner, sessionId: string): string[];
    readyContexts: Map<string, string>;
    userInputs(id: string): string[];
    snapshots: ReturnType<typeof createBudgetSnapshots>;
    manage(owner: ContextOwner, sessionId: string, model: string): void;
    token: string;
    enabled(): boolean;
    directoryManaged(path: string): boolean;
    owner(sessionId: string, directory: string): ContextOwner | undefined;
    block(owner: ContextOwner, sessionId: string): void;
    summaries: ReturnType<typeof createContextSummaries>;
    toolBytes(execution: boolean): number;
    log: Logger;
  },
): void {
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
      const { windows } = deps;
      const current = deps.snapshots.pending;
      routes.post('/ready', async (req) => {
        const { directory, id, version, active } = parseInput(
          z.object({ directory: z.string().min(1), id: z.string().uuid(), version: z.literal(2), active: z.boolean() }),
          req.body,
        );
        if (active) deps.readyContexts.set(directory, id);
        else if (deps.readyContexts.get(directory) === id) deps.readyContexts.delete(directory);
        return { version, accepted: true };
      });
      routes.get('/policy', async (req) => {
        const { directory } = parseInput(directoryQuery, req.query);
        return { version: 2, enabled: deps.enabled(), managed: deps.directoryManaged(directory) };
      });
      routes.get('/window', async (req) => {
        const { directory, sessionId, userId, verified } = parseInput(
          directoryQuery.extend({
            sessionId: z.string(),
            userId: z.string(),
            verified: z
              .string()
              .regex(/^[a-f0-9]{64}$/)
              .optional(),
          }),
          req.query,
        );
        const owner = deps.owner(sessionId, directory);
        // 退出、停止和目录错配均不得把一个已有持有者的会话改判成独立内部调用。
        if (!owner && (deps.retainsSession(sessionId) || windows.has(sessionId)))
          throw new AppError(ErrorCode.McpToolNotAllowed, 'No active context owner in this directory');
        if (!owner) return { version: 2, epoch: 'internal', intent: userId, generation: 0, users: [] };
        const bound = windows.bind(owner, { sessionId, directory });
        const { generation, checkpoint, progress, manual, reset, recovery } = windows.read(bound);
        const recallTool = owner.temporary ? undefined : await deps.recallTool(owner, sessionId, directory);
        const allowed = !!recallTool && deps.enabled();
        const summary =
          allowed && owner.kind === 'assistant' && deps.summaries.manager
            ? await deps.summaries.manager.read(
                { conversationId: owner.id, sessionId },
                directory,
                undefined,
                verified && checkpoint?.digest === verified ? checkpoint : undefined,
              )
            : allowed && owner.kind === 'attempt'
              ? await deps.summaries.readAttempt(sessionId, directory, owner, bound.epoch)
              : undefined;
        const previous = reset ? undefined : windows.latest(sessionId, true);
        const sample = previous
          ? {
              model: previous.model,
              toolDigest: previous.window.toolDigest,
              route: previous.window.route,
              limit: previous.limit,
              after: previous.after,
              step: previous.window.step,
              userId: previous.window.userId,
            }
          : undefined;
        const resume = recovery && (!recovery.used || recovery.resumedUser === userId);
        return {
          version: 2,
          sample,
          permittedTools: deps.permittedTools(owner, sessionId),
          requested: allowed ? windows.requested(bound, userId) : [],
          kind: owner.kind,
          ...(owner.temporary && { temporary: true }),
          ownerId: owner.id,
          epoch: bound.epoch,
          users: owner.kind === 'assistant' && !owner.temporary ? deps.userInputs(owner.id) : [],
          generation,
          checkpoint,
          progress,
          recallTool,
          reset,
          // 逐条坐标留在服务端。发送环节只需要已核对的一份内容与边界。
          summary: summary?.covered?.length
            ? { summaryText: summary.summaryText, uptoMessageId: summary.uptoMessageId }
            : undefined,
          intent: resume && recovery ? recovery.intent : userId,
          ...(recovery && !recovery.used
            ? { reason: 'overflow', smallerThan: recovery.smallerThan }
            : manual
              ? { reason: 'manual' }
              : {}),
        };
      });
      function stage(input: z.infer<typeof pageKey> | z.infer<typeof pageInput>) {
        const owner = deps.owner(input.sessionId, input.directory);
        if (!owner) throw new AppError(ErrorCode.McpToolNotAllowed, 'No active context owner');
        return windows.stage(windows.bind(owner, { sessionId: input.sessionId, directory: input.directory }), input);
      }
      routes.post('/staged', async (req) => stage(parseInput(pageKey, req.body)));
      routes.post('/stage', async (req) => stage(parseInput(pageInput, req.body)));
      routes.post('/reserve', async (req) => {
        const data = parseInput(reservation, req.body);
        const { sessionId, directory, snapshot } = data;
        const owner = deps.owner(sessionId, directory);
        if (!owner || owner.id !== snapshot.ownerId) return { blocked: true };
        const recall = owner.temporary ? undefined : await deps.recallTool(owner, sessionId, directory);
        const active = deps.owner(sessionId, directory);
        if (!active || owner.id !== active.id || !!recall !== snapshot.window.recall) return { blocked: true };
        const bound = windows.bind(active, { sessionId, directory });
        const permitted = new Set(deps.permittedTools(active, sessionId));
        if (data.tools.some((name) => /^agent-workflow(?:-app)?_/.test(name) && !permitted.has(name)))
          return { blocked: true };
        windows.reserve(bound, data);
        const { before, after, limit, window, blocked, model, calibrated, bytesPerToken, overBudgetWarning } = snapshot;
        deps.log.info(
          {
            ...ownerLog(owner),
            sessionId,
            model,
            requestId: window.requestId,
            generation: window.generation,
            band: window.band,
            before,
            after,
            limit,
            margin: window.margin,
            tools: window.toolCount,
            covered: window.covered,
            calibrated,
            bytesPerToken,
            overBudgetWarning,
            blocked,
            reason: window.reason,
          },
          'context budget',
        );
        if (snapshot.blocked) {
          deps.snapshots.set(sessionId, snapshot);
          if (active.kind === 'attempt') deps.block(active, sessionId);
          return { blocked: true };
        }
        deps.manage(active, sessionId, snapshot.model);
        if (
          active.kind === 'attempt' &&
          recall &&
          deps.enabled() &&
          limit &&
          before + window.beforeMargin >= limit * WARM_RATIO &&
          window.step !== window.userId
        ) {
          void deps.summaries.warm({
            sessionId,
            directory,
            epoch: bound.epoch,
            owner: active,
            model,
            recallTool: recall,
            uptoMessageId: window.step,
            limit,
            current: async () => {
              if (recall !== (await deps.recallTool(active, sessionId, directory))) return false;
              const now = deps.owner(sessionId, directory);
              return !!now && now.id === active.id && windows.bind(now, { sessionId, directory }).epoch === bound.epoch;
            },
          });
        }
        current.set(sessionId, data);
        return { blocked: false };
      });
      routes.post('/authorize', async (req) => {
        const { sessionId, directory, requestId, tool } = parseInput(
          z.object({ sessionId: z.string(), directory: z.string(), requestId: z.string(), tool: z.string() }),
          req.body,
        );
        const owner = deps.owner(sessionId, directory);
        if (!owner) return { permitted: false };
        if (/^agent-workflow(?:-app)?_/.test(tool) && !deps.permittedTools(owner, sessionId).includes(tool))
          return { permitted: false };
        return { permitted: windows.permitted(windows.bind(owner, { sessionId, directory }), requestId, tool) };
      });
      routes.post('/received', async (req) => {
        const { sessionId, requestId, status } = parseInput(
          z.object({ sessionId: z.string(), requestId: z.string(), status: z.number().int().min(100).max(599) }),
          req.body,
        );
        const pending = current.get(sessionId);
        if (!pending || pending.snapshot.window.requestId !== requestId) return { accepted: false };
        current.delete(sessionId);
        const { snapshot, directory } = pending;
        const owner = deps.owner(sessionId, directory);
        if (!owner || owner.id !== snapshot.ownerId) return { accepted: false };
        if (windows.bind(owner, { sessionId, directory }).epoch !== pending.epoch) return { accepted: false };
        if (!windows.received(sessionId, requestId, status)) return { accepted: false };
        if (status < 400) windows.delivered(pending);
        deps.snapshots.set(sessionId, snapshot);
        if (owner.kind === 'assistant' && !owner.temporary && status < 400 && deps.enabled()) {
          const recall = await deps.recallTool(owner, sessionId, directory);
          deps.summaries.manager?.request(
            { conversationId: owner.id, sessionId },
            directory,
            requestId,
            snapshot,
            snapshot.receipt,
            recall,
          );
        }
        return { accepted: true };
      });
      routes.get('/scope', async (req) => {
        const { directory, sessionId } = parseInput(directoryQuery, req.query);
        if (!sessionId) return { enabled: deps.enabled() && deps.directoryManaged(directory) };
        const owner = deps.owner(sessionId, directory);
        if (!owner) return { enabled: false, ownerId: null };
        const enabled = deps.enabled();
        const recallTool = enabled ? await deps.recallTool(owner, sessionId, directory) : undefined;
        return {
          enabled,
          kind: owner.kind,
          ownerId: owner.id,
          toolBytes: deps.toolBytes(owner.kind === 'attempt'),
          recallTool,
          ...(recallTool && {
            summary:
              owner.kind === 'assistant' && deps.summaries.manager
                ? await deps.summaries.manager.read({ conversationId: owner.id, sessionId }, directory)
                : deps.summaries.get(sessionId, owner),
          }),
        };
      });
      routes.post('/budget', async (req) => {
        const { directory, summary, receipt, requestId, ...data } = parseInput(report, req.body);
        const owner = deps.owner(data.sessionId, directory);
        if (!owner || owner.id !== data.ownerId) return { blocked: true };
        // 开关可在消息转换与最后一次预算检查之间关闭。
        const enabled = deps.enabled();
        const effective = enabled ? data.after : data.before;
        const overBudgetWarning = data.limit !== null && effective > data.limit;
        const blocked = owner.kind === 'attempt' && !enabled && overBudgetWarning;
        if (enabled) deps.manage(owner, data.sessionId, data.model);
        deps.snapshots.set(data.sessionId, { ...data, receipt, overBudgetWarning, blocked });
        if (blocked) deps.block(owner, data.sessionId);
        else if (enabled && owner.kind === 'assistant' && requestId) {
          const recall = await deps.recallTool(owner, data.sessionId, directory);
          deps.summaries.manager?.request(
            { conversationId: owner.id, sessionId: data.sessionId },
            directory,
            requestId,
            { ...data, blocked, overBudgetWarning },
            receipt,
            recall,
          );
        } else if (summary && enabled && owner.kind === 'attempt') {
          const recallTool = await deps.recallTool(owner, data.sessionId, directory);
          if (recallTool)
            void deps.summaries.generate({
              recallTool,
              ...summary,
              sessionId: data.sessionId,
              owner,
              directory,
            });
        }
        deps.log.info({ ...data, ...ownerLog(owner), effective, overBudgetWarning, blocked }, 'context budget');
        return { blocked };
      });
    },
    { prefix: OPENCODE_CONTEXT_PATH },
  );
}
