import { AppError, type ContextBudgetSnapshot, ErrorCode, type ProjectionReceipt } from '@aw/shared';

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { parseInput } from '../../core/http/errors.ts';
import { hasToken } from '../../core/http/mcp-endpoint.ts';
import type { Logger } from '../../core/logger.ts';
import { OPENCODE_CONTEXT_PATH } from './opencode.config.ts';
import { type ContextOwner, ownerLog } from './opencode.context-owner.ts';
import type { AssistantManager } from './opencode.manager.ts';
import { reservation, type WindowStore } from './opencode.window-store.ts';

const directoryQuery = z.object({ directory: z.string().min(1), sessionId: z.string().optional() });
const editEvent = z.object({
  sessionId: z.string(),
  directory: z.string(),
  callId: z.string(),
  phase: z.enum(['before', 'after']),
  paths: z.array(z.string()),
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

    snapshots: ReturnType<typeof createBudgetSnapshots>;
    manage(owner: ContextOwner, sessionId: string, model: string): void;
    token: string;
    enabled(): boolean;
    directoryManaged(path: string): boolean;
    owner(sessionId: string, directory: string): ContextOwner | undefined;
    block(owner: ContextOwner, sessionId: string): void;
    manager: AssistantManager;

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
        const { directory, sessionId, userId, agent } = parseInput(
          directoryQuery.extend({
            sessionId: z.string(),
            userId: z.string(),
            agent: z.string().optional(),
          }),
          req.query,
        );
        const owner = deps.owner(sessionId, directory);
        // 退出、停止和目录错配均不得把一个已有持有者的会话改判成独立内部调用。
        if (!owner && (deps.retainsSession(sessionId) || windows.has(sessionId)))
          throw new AppError(ErrorCode.McpToolNotAllowed, 'No active context owner in this directory');
        if (!owner) return { version: 2, epoch: 'internal', intent: userId, generation: 0 };
        const bound = windows.bind(owner, { sessionId, directory });
        const { generation, checkpoint, progress, manual, reset, recovery, summary } = await deps.manager.read(
          bound,
          agent,
        );
        const recallTool = owner.temporary ? undefined : await deps.recallTool(owner, sessionId, directory);
        const allowed = !!recallTool && deps.enabled();
        const previous = reset ? undefined : windows.latest(sessionId, true);
        const sample = previous
          ? {
              model: previous.model,
              generation: previous.window.generation,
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
          generation,
          checkpoint,
          progress,
          recallTool,
          reset,
          // 逐条坐标留在服务端。发送环节只需要已核对的一份内容与边界。
          summary: summary ? { summaryText: summary.summaryText, uptoMessageId: summary.uptoMessageId } : undefined,
          intent: resume && recovery ? recovery.intent : userId,
          ...(recovery && !recovery.used
            ? { reason: 'overflow', smallerThan: recovery.smallerThan }
            : manual
              ? { reason: 'manual' }
              : {}),
        };
      });
      routes.post('/handoff', async (req, reply) => {
        const { directory, sessionId, primary, ...proposal } = parseInput(
          z.object({
            directory: z.string(),
            sessionId: z.string(),
            primary: z.string().min(1),
            through: z.number().int().positive(),
            digest: z.string().regex(/^[a-f0-9]{64}$/),
            parent: z.number().int().nonnegative(),
            epoch: z.string(),
          }),
          req.body,
        );
        const owner = deps.owner(sessionId, directory);
        if (!owner) throw new AppError(ErrorCode.McpToolNotAllowed, 'No active context owner');
        const stop = new AbortController();
        const cancel = () => stop.abort();
        reply.raw.once('close', cancel);
        try {
          return await deps.manager.handoff(
            windows.bind(owner, { sessionId, directory }),
            primary,
            proposal,
            stop.signal,
          );
        } finally {
          reply.raw.off('close', cancel);
        }
      });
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
        if (status < 400 && deps.enabled())
          deps.manager.received(windows.bind(owner, { sessionId, directory }), snapshot, snapshot.receipt);
        return { accepted: true };
      });
    },
    { prefix: OPENCODE_CONTEXT_PATH },
  );
}
