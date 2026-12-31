import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { AppError, ErrorCode } from '@aw/shared';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  InitializeResultSchema,
  isInitializeRequest,
  isJSONRPCRequest,
  isJSONRPCResultResponse,
  type JSONRPCMessage,
} from '@modelcontextprotocol/sdk/types.js';
import type { McpLocalConfig, McpRemoteConfig } from '@opencode-ai/sdk/v2';
import type { Logger } from '../../core/logger.ts';
import { toolEnvironment } from '../../core/tool-environment.ts';

type Target = McpLocalConfig | McpRemoteConfig;

/** 工作区清单检查与复用服务的原生调用使用相同的目录、环境过滤和 HTTP 配置，各自建立协议会话。 */
export function createMcpTransport(config: Target, directory: string, environment: NodeJS.ProcessEnv) {
  if (config.type === 'remote')
    return new StreamableHTTPClientTransport(new URL(config.url), {
      requestInit: config.headers ? { headers: config.headers } : {},
    });
  const [command, ...args] = config.command;
  if (!command) throw new AppError(ErrorCode.AssistantWorkspaceToolUnavailable, 'Missing MCP command');
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(toolEnvironment({ ...environment, ...config.environment })))
    if (value !== undefined) env[key] = value;
  return new StdioClientTransport({ command, args, env, cwd: resolve(directory, config.cwd ?? '.'), stderr: 'ignore' });
}

// OpenCode 1.19 的状态接口只返回名称和状态。每次 add 使用独立的 MCP 传输，
// 在原连接上询问标准 ping，不向同名的新服务发任何请求。工具调用、进度、取消和媒体仍由 OpenCode 处理。
function channel(config: Target, directory: string, log: Logger, env: NodeJS.ProcessEnv) {
  const inbound = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID });
  const outbound = createMcpTransport(config, directory, env);
  const probes = new Map<string, (answer: boolean) => void>();
  let stream: ServerResponse | undefined;
  let initialization: string | number | undefined;
  let closing: Promise<void> | undefined;
  const fail = () => log.warn('OpenCode MCP transport closed unexpectedly');
  inbound.onerror = fail;
  outbound.onerror = fail;
  outbound.onmessage = (message) => {
    if (initialization !== undefined && isJSONRPCResultResponse(message) && message.id === initialization) {
      initialization = undefined;
      const parsed = InitializeResultSchema.safeParse(message.result);
      if (parsed.success && outbound instanceof StreamableHTTPClientTransport)
        outbound.setProtocolVersion(parsed.data.protocolVersion);
    }
    void inbound.send(message).catch(fail);
  };
  async function forward(message: JSONRPCMessage) {
    if (isJSONRPCRequest(message) && isInitializeRequest(message)) {
      initialization = message.id;
      await outbound.start();
    }
    await outbound.send(message);
  }
  inbound.onmessage = (message) => {
    if (isJSONRPCResultResponse(message) && typeof message.id === 'string') {
      const finish = probes.get(message.id);
      if (finish) return finish(true);
    }
    void forward(message).catch(async () => {
      fail();
      if (isJSONRPCRequest(message))
        await inbound
          .send({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'MCP transport unavailable' } })
          .catch(fail);
    });
  };
  function close() {
    if (closing) return closing;
    stream = undefined;
    for (const finish of probes.values()) finish(false);
    closing = Promise.all([inbound.close(), outbound.close()]).then(() => undefined);
    return closing;
  }
  return {
    async handle(req: IncomingMessage, res: ServerResponse) {
      if (closing) {
        res.writeHead(410).end();
        return;
      }
      if (req.method === 'GET' && !stream && inbound.sessionId && req.headers['mcp-session-id'] === inbound.sessionId) {
        stream = res;
        res.once('close', () => void close().catch(fail));
      }
      await inbound.handleRequest(req, res);
    },
    connected: () => !closing && stream !== undefined && !stream.destroyed,
    detached: () => closing !== undefined || stream?.destroyed === true,
    async confirm(signal: AbortSignal) {
      if (!this.connected() || signal.aborted) return false;
      const id = randomUUID();
      const answer = Promise.withResolvers<boolean>();
      const abort = () => answer.resolve(false);
      probes.set(id, answer.resolve);
      signal.addEventListener('abort', abort, { once: true });
      try {
        await inbound.send({ jsonrpc: '2.0', method: 'ping', id });
        return (await answer.promise) && this.connected();
      } catch {
        return false;
      } finally {
        probes.delete(id);
        signal.removeEventListener('abort', abort);
      }
    },
    close,
  };
}

/** 一个复用连接共用一个回环端口。每条登记有独立的临时凭据，释放即失效，不持久化。 */
export async function createRegistrationServer(log: Logger, env: NodeJS.ProcessEnv) {
  const channels = new Map<string, ReturnType<typeof channel>>();
  const server = createServer((req, res) => {
    const registration = channels.get(req.headers.authorization ?? '');
    if (!registration || req.url !== '/mcp' || req.headers.origin) {
      res.writeHead(403).end();
      return;
    }
    void registration.handle(req, res).catch(() => {
      log.warn('OpenCode MCP transport failed');
      res.destroy();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing MCP registration address');
  const url = `http://127.0.0.1:${address.port}/mcp`;
  return {
    create(config: Target, directory: string) {
      const key = `Bearer ${randomUUID()}`;
      const registration = channel(config, directory, log, env);
      channels.set(key, registration);
      return {
        ...registration,
        target: {
          type: 'remote',
          url,
          headers: { Authorization: key },
          oauth: false,
          ...(config.timeout !== undefined && { timeout: config.timeout }),
        } satisfies McpRemoteConfig,
        async close() {
          channels.delete(key);
          await registration.close();
        },
      };
    },
    async close() {
      const stopped = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await Promise.all([...channels.values()].map((c) => c.close()));
      channels.clear();
      await stopped;
    },
  };
}
