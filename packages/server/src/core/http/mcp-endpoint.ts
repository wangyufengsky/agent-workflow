import { timingSafeEqual } from 'node:crypto';
import { AppError, ErrorCode, MCP_PROGRESS_INTERVAL_MS } from '@aw/shared';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { type Clock, systemClock } from '../clock.ts';

/** What an MCP endpoint serves: `tools/list` and `tools/call`. */
export type McpTools = {
  list(): Tool[];
  call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<CallToolResult>;
};

export function hasToken(req: FastifyRequest, token: string): boolean {
  const presented = Buffer.from(req.headers.authorization ?? '');
  const expected = Buffer.from(`Bearer ${token}`);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

/**
 * 长耗时工具（读图、文档、数据库调查等）定期推送进度心跳，配合客户端 `resetTimeoutOnProgress` 保活。
 * 发送失败时立刻停掉后续心跳；若调用尚未中止则交由 `onError` 记录，不静默吞错。
 */
export function startProgressHeartbeat(options: {
  clock: Clock;
  intervalMs: number;
  signal: AbortSignal;
  sendProgress: (progress: number) => Promise<void>;
  onError: (err: unknown, progress: number) => void;
}): () => void {
  const { clock, intervalMs, signal, sendProgress, onError } = options;
  if (intervalMs <= 0) return () => {};
  let progress = 0;
  let stopped = false;
  let cancel: (() => void) | undefined;
  const stop = () => {
    stopped = true;
    cancel?.();
    cancel = undefined;
  };
  const scheduleNext = () => {
    if (stopped || signal.aborted) return;
    cancel = clock.schedule(intervalMs, () => {
      cancel = undefined;
      if (stopped || signal.aborted) return;
      const nextProgress = ++progress;
      scheduleNext();
      void sendProgress(nextProgress).catch((err: unknown) => {
        stop();
        if (!signal.aborted) onError(err, nextProgress);
      });
    });
  };
  scheduleNext();
  return stop;
}

/**
 * An MCP endpoint (`/mcp/exec` 12 §7, `/mcp/assistant` 15 §2): stateless Streamable HTTP, one MCP server per
 * request, guarded by its own per-launch token (separate from the renderer token, D25). Only POST is served; there
 * is no session to resume.
 */
export function registerMcpEndpoint(
  server: FastifyInstance,
  options: { path: string; name: string; token: string; tools: McpTools; progressIntervalMs?: number; clock?: Clock },
): void {
  const { path, name, token, tools, progressIntervalMs = MCP_PROGRESS_INTERVAL_MS, clock = systemClock } = options;

  server.post(path, async (req, reply) => {
    if (!hasToken(req, token)) throw new AppError(ErrorCode.Unauthorized, 'Missing or invalid MCP token');
    const mcp = new Server({ name, version: '1' }, { capabilities: { tools: {} } });
    mcp.setRequestHandler(ListToolsRequestSchema, () => ({ tools: tools.list() }));
    const connection = new AbortController();
    mcp.setRequestHandler(CallToolRequestSchema, async (request, { signal, sendNotification }) => {
      const progressToken = request.params._meta?.progressToken;
      const callSignal = AbortSignal.any([signal, connection.signal]);
      const stopHeartbeat =
        progressToken === undefined
          ? undefined
          : startProgressHeartbeat({
              clock,
              intervalMs: progressIntervalMs,
              signal: callSignal,
              sendProgress: (progress) =>
                sendNotification({
                  method: 'notifications/progress',
                  params: { progressToken, progress },
                }),
              onError: (err, progress) => {
                req.log.warn({ err, tool: request.params.name, progress }, 'MCP progress heartbeat failed');
              },
            });
      try {
        return await tools.call(request.params.name, request.params.arguments ?? {}, callSignal);
      } finally {
        stopHeartbeat?.();
      }
    });
    // No session id generator: stateless mode.
    const transport = new StreamableHTTPServerTransport({});
    reply.hijack();
    reply.raw.on('close', () => {
      connection.abort();
      void mcp.close();
    });
    // The SDK's own transport type does not satisfy its Transport interface under exactOptionalPropertyTypes.
    await mcp.connect(transport as Transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  });

  const notAllowed = async (_req: FastifyRequest, reply: { code(n: number): { send(): unknown } }) =>
    reply.code(405).send();
  server.get(path, notAllowed);
  server.delete(path, notAllowed);
}
