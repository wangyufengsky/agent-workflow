import { mkdtemp, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MCP_TOOL_PREFIX, McpToolName } from '@aw/shared';
import { z } from 'zod';

const wire = z.object({
  model: z.string(),
  messages: z.array(
    z.object({
      role: z.string(),
      content: z.unknown(),
      tool_calls: z.unknown().optional(),
      tool_call_id: z.string().optional(),
    }),
  ),
  tools: z.array(z.unknown()).default([]),
});
export type Request = z.infer<typeof wire>;
export type ToolReply = { name: string; args: Record<string, unknown> };
type OnRequest = (req: IncomingMessage, request: Request) => Promise<void>;
type Scenario = { requests: Request[]; pendingNative: PromiseWithResolvers<void>; inventory: ToolReply[] };
export const handoff = 'CHECKPOINT-781';
export const chapter = 'VERIFY_NATIVE_CONTINUATION';
export const credential = 'sk-test-only-secret-123456';
export const text = (request: Request) => JSON.stringify(request.messages);
function reject(res: ServerResponse, status: number, message: string) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(
    JSON.stringify({
      error: {
        message,
        code: status === 400 ? 'context_length_exceeded' : status === 503 ? 'service_unavailable' : 'invalid_api_key',
        type: 'invalid_request_error',
      },
    }),
  );
}
async function respond(
  req: IncomingMessage,
  res: ServerResponse,
  { requests, pendingNative, inventory }: Scenario,
  onRequest?: OnRequest,
) {
  const body: Buffer[] = [];
  for await (const part of req) body.push(Buffer.from(part));
  const request = wire.parse(JSON.parse(Buffer.concat(body).toString('utf8')));
  requests.push(request);
  await onRequest?.(req, request);
  const { model, messages, tools } = request;
  const last = messages.at(-1);
  const prompt = typeof last?.content === 'string' ? last.content : (JSON.stringify(last?.content) ?? '');
  const manager = model === 'manager';
  const native = !manager && tools.length === 0;
  let content = 'ok';
  let tool: ToolReply | undefined;
  if (manager) {
    if (prompt.includes('STALL_MANAGER')) return;
    if (prompt.includes('OUTAGE')) {
      if (
        prompt.includes('LONG_OUTAGE') ||
        requests.filter((r) => r.model === 'manager' && text(r).includes('SHORT_OUTAGE')).length === 1
      )
        return reject(res, 503, 'Manager gateway temporarily unavailable');
      content = handoff;
    } else if (prompt.includes('ALWAYS_TOO_LONG'))
      return reject(res, 400, "This model's maximum context length is 1000 tokens. Please reduce your input.");
    else if (prompt.includes('EARLIER_HANDOFF') && !prompt.includes('<previous_summary>'))
      content = 'PREVIOUS_AW_HANDOFF';
    else if (prompt.includes('SPLIT_ME') || prompt.includes(`<previous_summary>${handoff}`)) {
      if (Buffer.byteLength(prompt) > 13000)
        return reject(res, 400, "This model's maximum context length is 3000 tokens. Please reduce your input.");
      content = handoff;
    } else return reject(res, 401, `Manager access denied. Authorization: Bearer ${credential}`);
  } else if (native) {
    if (model === 'cancel' && requests.filter((r) => r.model === model && !r.tools.length).length === 1) {
      pendingNative.resolve();
      return;
    }
    if (model === 'retry' && requests.filter((r) => r.model === model && r.tools.length === 0).length === 1)
      return reject(res, 503, 'Native gateway temporarily unavailable');
    if (model === 'broken') return reject(res, 401, `Native access denied. token=${credential}`);
    content = model === 'large' ? handoff + 'X'.repeat(34000) : handoff;
  } else if (model === 'inventory' && last?.role === 'user') {
    tool = inventory.shift();
  } else if (model === 'desktop') {
    content =
      text(request).includes(handoff) && prompt.includes('继续核对')
        ? '核对完成，章节编号保持不变。'
        : '已记下本章的核对要求。';
  } else if (model === 'pending' && prompt.includes('FRESH_GOAL') && text(request).includes(handoff)) {
    tool = { name: MCP_TOOL_PREFIX + McpToolName.SubmitResult, args: { summary: 'Fresh goal completed' } };
  } else if (model === 'chain' && text(request).includes(handoff)) {
    if (requests.filter((r) => r.model === model && r.tools.length === 0).length === 1 && last?.role === 'user')
      tool = { name: 'read', args: { filePath: 'README.md' } };
  } else if (model === 'chapter') {
    const target = /"id":"([\w-]+)","title":"VERIFY_NATIVE_CONTINUATION"/.exec(prompt);
    if (
      target &&
      prompt.includes(MCP_TOOL_PREFIX + McpToolName.SubmitDesignSection) &&
      text(request).includes(handoff)
    ) {
      tool = {
        name: MCP_TOOL_PREFIX + McpToolName.SubmitDesignSection,
        args: {
          sectionId: target[1],
          summary: '原会话提交',
          blocks: [{ type: 'markdown', markdown: '原会话提交' }],
          files: [],
          diagrams: [],
        },
      };
    } else if (last?.role === 'user' && !text(request).includes(handoff)) {
      tool = { name: 'read', args: { filePath: 'README.md' } };
    }
  } else if (model === 'overflow' && !text(request).includes(handoff)) {
    return reject(res, 400, "This model's maximum context length is 8192 tokens. Please reduce your input.");
  }
  reply(res, request, requests.length, content, tool);
}

function reply(res: ServerResponse, request: Request, index: number, content: string, tool?: ToolReply) {
  const { model } = request;
  const delta = !tool
    ? { role: 'assistant', content }
    : {
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: `call_${index}`,
            type: 'function',
            function: { name: tool.name, arguments: JSON.stringify(tool.args) },
          },
        ],
      };
  const base = { id: 'chatcmpl-test', created: 0, model, object: 'chat.completion.chunk' };
  const resumed = model === 'desktop' && text(request).includes(handoff);
  const tokens = tool?.name === 'read' ? 29000 : resumed ? 1000 : 9000;
  const usage = { prompt_tokens: tokens, completion_tokens: 4, total_tokens: tokens + 4 };
  res.setHeader('content-type', 'text/event-stream');
  res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
  res.write(
    'data: ' +
      JSON.stringify({
        ...base,
        choices: [{ index: 0, delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }],
        usage,
      }) +
      '\n\n',
  );
  res.end('data: [DONE]\n\n');
}

/** 仅替代供应商 HTTP 接口。工具、压缩和回合均由真实 OpenCode 调度。 */
export function compactionProvider(onRequest?: OnRequest) {
  const state: Scenario = { requests: [], pendingNative: Promise.withResolvers<void>(), inventory: [] };
  const server = createServer((req, res) => void respond(req, res, state, onRequest));
  return {
    ...state,
    async start({ vision = false } = {}) {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing provider address');
      const home = await mkdtemp(join(tmpdir(), 'aw-context-oc-'));
      const config = join(home, 'opencode.json');
      const spec = (context: number) => ({ name: 'Test', tool_call: true, limit: { context, output: 1024 } });
      await writeFile(
        config,
        JSON.stringify({
          enabled_providers: ['fixture'],
          provider: {
            fixture: {
              npm: '@ai-sdk/openai-compatible',
              options: { baseURL: `http://127.0.0.1:${address.port}/v1`, apiKey: 'unused' },
              models: {
                inventory: {
                  ...spec(256000),
                  ...(vision && { attachment: true, modalities: { input: ['text', 'image'], output: ['text'] } }),
                },
                desktop: spec(11000),
                retry: spec(11000),
                pending: spec(11000),
                cancel: spec(11000),
                large: spec(11000),
                tight: spec(11000),
                overflow: spec(32000),
                broken: spec(11000),
                chapter: spec(32000),
                chain: spec(11000),
                manager: spec(64000),
              },
            },
          },
        }),
      );
      return {
        ...process.env,
        OPENCODE_CONFIG: config,
        OPENCODE_TEST_HOME: home,
        OPENCODE_DISABLE_MODELS_FETCH: '1',
        OPENCODE_DB: join(home, 'opencode.db'),
        ...Object.fromEntries(['DATA', 'CONFIG', 'STATE', 'CACHE'].map((key) => [`XDG_${key}_HOME`, join(home, key)])),
      };
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
