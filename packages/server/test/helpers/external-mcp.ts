import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
export const evidence = {
  content: [
    { type: 'text', text: 'RESULT_A' },
    { type: 'image', mimeType: 'image/png', data: png },
    { type: 'resource', resource: { uri: 'demo:///report.txt', mimeType: 'text/plain', text: 'BODY_A' } },
  ],
  structuredContent: { reference: 'STRUCTURED_A' },
};
const wire = z.object({
  tools: z.array(z.unknown()).default([]),
  messages: z.array(z.object({ role: z.string(), content: z.unknown() })),
});
const tool = z.object({ function: z.object({ name: z.string() }) });
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

// 只记录定义字节、是否收到各类结果和首轮调用意图。原始请求、请求头、目录均不落日志。
function modelProbe(token: string) {
  const turns: {
    names: string[];
    total: number;
    external: number;
    text: boolean;
    body: boolean;
    image: boolean;
    structured: boolean;
  }[] = [];
  let exposed = false;
  async function respond(req: IncomingMessage, res: ServerResponse) {
    let raw = '';
    req.setEncoding('utf8');
    for await (const chunk of req) raw += chunk;
    exposed ||= raw.includes(token);
    const { messages, tools } = wire.parse(JSON.parse(raw));
    const external = tools.filter((t) => tool.parse(t).function.name.startsWith('atlas_'));
    const names = external.map((t) => tool.parse(t).function.name).sort();
    const last = messages.at(-1);
    const requested = last?.role === 'user' ? /CALL (atlas_\w+)/.exec(JSON.stringify(last.content))?.[1] : undefined;
    const call = requested && names.includes(requested);
    if (tools.length)
      turns.push({
        names,
        total: bytes(tools),
        external: external.length ? bytes(external) : 0,
        text: raw.includes('RESULT_A'),
        body: raw.includes('BODY_A'),
        image: raw.includes(png),
        structured: raw.includes('STRUCTURED_A'),
      });
    const delta = call
      ? {
          role: 'assistant',
          tool_calls: [
            { index: 0, id: `call_${turns.length}`, type: 'function', function: { name: requested, arguments: '{}' } },
          ],
        }
      : { role: 'assistant', content: 'done' };
    const base = { id: 'chatcmpl-mcp', created: 0, model: 'sample', object: 'chat.completion.chunk' };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const [data, finish] of [
      [delta, null],
      [{}, call ? 'tool_calls' : 'stop'],
    ]) {
      res.write(
        `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: data, finish_reason: finish }] })}\n\n`,
      );
    }
    res.end('data: [DONE]\n\n');
  }
  return { respond, turns, exposed: () => exposed };
}

// 每次握手分配独立协议会话，区分连接测试、工作区检查、原生调用和按需重连。
function mcpProbe() {
  const calls: { connection: number; name: string; progress: boolean; cancelled: boolean }[] = [];
  const clients = new Map<string, StreamableHTTPServerTransport>();
  let held = Promise.withResolvers<AbortSignal>();
  const release = Promise.withResolvers<void>();
  async function open() {
    const server = new Server({ name: 'atlas', version: '1' }, { capabilities: { tools: {} } });
    const connection = clients.size + 1;
    const key = randomUUID();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => key });
    clients.set(key, transport);
    server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: ['read', 'wait'].map((name) => ({
        name,
        description: 'Read a local synthetic record',
        inputSchema: { type: 'object' as const, properties: {} },
      })),
    }));
    server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal, sendNotification }) => {
      const progressToken = params._meta?.progressToken;
      const call = { connection, name: params.name, progress: progressToken !== undefined, cancelled: false };
      calls.push(call);
      if (progressToken !== undefined)
        await sendNotification({ method: 'notifications/progress', params: { progressToken, progress: 1, total: 2 } });
      if (params.name === 'wait') {
        held.resolve(signal);
        held = Promise.withResolvers<AbortSignal>();
        if (!signal.aborted) await Promise.race([once(signal, 'abort'), release.promise]);
        call.cancelled = signal.aborted;
      }
      return evidence;
    });
    // Server.connect 在实例上设置回调，SDK 的 HTTP 实例将未设置的可选回调声明为显式 undefined。
    const channel: Pick<Transport, 'start' | 'send' | 'close'> = transport;
    await server.connect(channel);
    return transport;
  }
  async function respond(req: IncomingMessage, res: ServerResponse) {
    const key = req.headers['mcp-session-id'];
    const client = typeof key === 'string' ? clients.get(key) : await open();
    if (!client) return res.writeHead(404).end();
    await client.handleRequest(req, res);
  }
  return {
    respond,
    calls,
    pending: () => held.promise,
    release,
    close: () => Promise.all([...clients.values()].map((t) => t.close())),
  };
}

export async function startProbe() {
  const token = randomUUID();
  const headers = { Authorization: `Bearer ${token}` };
  const model = modelProbe(token);
  const mcp = mcpProbe();
  const errors: unknown[] = [];
  const server = createServer(async (req, res) => {
    try {
      if (req.url?.startsWith('/npm/')) return res.writeHead(404).end();
      if (req.url === '/v1/chat/completions') return await model.respond(req, res);
      if (req.url !== '/mcp' || req.headers.authorization !== headers.Authorization) return res.writeHead(403).end();
      await mcp.respond(req, res);
    } catch (error) {
      errors.push(error);
      res.destroy();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing local MCP address');
  const origin = `http://127.0.0.1:${address.port}`;
  const home = await mkdtemp(join(tmpdir(), 'aw-mcp-oc-'));
  const config = join(home, 'opencode.json');
  await writeFile(
    config,
    JSON.stringify({
      enabled_providers: ['fixture'],
      provider: {
        fixture: {
          npm: '@ai-sdk/openai-compatible',
          options: { baseURL: `${origin}/v1`, apiKey: 'unused' },
          models: {
            sample: {
              name: 'Test',
              tool_call: true,
              attachment: true,
              modalities: { input: ['text', 'image'], output: ['text'] },
              limit: { context: 256000, output: 1024 },
            },
          },
        },
      },
    }),
  );
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    HOME: home,
    USERPROFILE: home,
    OPENCODE_TEST_HOME: home,
    OPENCODE_CONFIG: config,
    OPENCODE_DB: join(home, 'opencode.db'),
    // OpenCode 会为新配置目录后台安装插件。目录刷新与包查询均只走本机（D182）。
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_MODELS_URL: origin,
    npm_config_registry: `${origin}/npm/`,
    ...Object.fromEntries(['DATA', 'CONFIG', 'STATE', 'CACHE'].map((k) => [`XDG_${k}_HOME`, join(home, k)])),
  };
  return {
    url: `${origin}/mcp`,
    env,
    headers,
    token,
    model,
    mcp,
    errors,
    async close() {
      await mcp.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
