import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';

const schema = z.looseObject({
  stream: z.boolean().optional(),
  model: z.string(),
  messages: z.array(
    z.looseObject({
      role: z.string(),
      content: z.unknown(),
      tool_call_id: z.string().optional(),
      tool_calls: z
        .array(z.looseObject({ id: z.string(), function: z.looseObject({ name: z.string(), arguments: z.string() }) }))
        .optional(),
    }),
  ),
  tools: z.array(z.looseObject({ function: z.looseObject({ name: z.string() }) })).optional(),
});
export type Completion = z.infer<typeof schema>;
const source = z.object({
  messageId: z.string(),
  partId: z.string(),
  role: z.string(),
  text: z.string(),
  tool: z.string().optional(),
  status: z.string().optional(),
  offset: z.number(),
});
const packet = z.object({
  previous: z.string().optional(),
  history: z.array(source).min(1),
  recent: z.array(source).optional(),
});
// 管理员可以沿用业务模型，按实际请求内容识别用途。
export function handoffReply(text: string) {
  return `<handoff>${text}</handoff>`;
}

export function handoffInput(body: Completion) {
  const message = body.messages.at(-1);
  return message?.role === 'user' ? handoffText(message.content) : undefined;
}
export function handoffText(text: unknown) {
  if (typeof text !== 'string' || !text.startsWith('{')) return;
  try {
    return packet.safeParse(JSON.parse(text)).data;
  } catch {
    return;
  }
}
export type Call = { name: string; args: Record<string, unknown> };
type Reply =
  | string
  | Call[]
  | { text: string; calls: Call[]; usage?: { input: number; output: number } }
  | { streamError: string }
  | { status: number; message: string; code: string };
export const controlledModel = 'aw-continuity/primary';
export const managerModel = 'aw-reviewer/manager';
/** 真实 OpenCode 连接的进程内兼容端点，记录线上请求形状；仅供合成数据使用。 */
export async function startContinuityModel(
  respond: (body: Completion, toolDigest: string) => Reply | Promise<Reply>,
  primaryContext = 16000,
  output = 3000,
) {
  const requests: Completion[] = [];
  let inFlight = 0,
    peak = 0;
  const wire: { bytes: number; hasPrivateHeader: boolean }[] = [];
  const errors: unknown[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Uint8Array[] = [];
    for await (const chunk of req) chunks.push(chunk);
    try {
      const raw: unknown = JSON.parse(Buffer.concat(chunks).toString());
      // zod 解析定义会重排键。对照插件时须从收到的对象直接计算指纹。
      const body = schema.parse(raw);
      const tools = typeof raw === 'object' && raw && 'tools' in raw ? raw.tools : [];
      const toolDigest = createHash('sha256').update(JSON.stringify(tools)).digest('hex');
      if (
        body.model === 'manager' &&
        (req.headers.authorization !== 'Bearer test-only-review' || !req.url?.startsWith('/review/'))
      )
        throw new Error('Manager selected the wrong destination');
      if (body.model === 'primary' && req.headers.authorization === 'Bearer test-only-review')
        throw new Error('Primary selected the wrong credential');
      const base = { id: 'chatcmpl-controlled', created: 0, model: body.model };
      const usage = { prompt_tokens: 120, completion_tokens: 20, total_tokens: 140 };
      if (!body.stream) {
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            ...base,
            object: 'chat.completion',
            choices: [{ index: 0, message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
            usage,
          }),
        );
        return;
      }
      requests.push(body);
      wire.push({
        bytes: Buffer.concat(chunks).byteLength,
        hasPrivateHeader: Object.keys(req.headers).some((k) => k.startsWith('x-aw-')),
      });
      const index = requests.length;
      inFlight++;
      peak = Math.max(peak, inFlight);
      res.once('finish', () => {
        inFlight--;
      });
      const response = await respond(body, toolDigest);
      if (typeof response === 'object' && 'status' in response) {
        res.writeHead(response.status, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({ error: { message: response.message, code: response.code, type: 'invalid_request_error' } }),
        );
        return;
      }
      res.setHeader('content-type', 'text/event-stream');
      const send = (event: unknown) => res.write('data: ' + JSON.stringify(event) + '\n\n');
      if (typeof response === 'object' && 'streamError' in response) {
        send({ error: { type: 'server_error', message: response.streamError } });
        res.end('data: [DONE]\n\n');
        return;
      }
      const header = { ...base, object: 'chat.completion.chunk' };
      let answer: string | Call[];
      if (typeof response === 'object' && 'calls' in response) {
        answer = response.calls;
        if (response.usage) {
          usage.prompt_tokens = response.usage.input;
          usage.completion_tokens = response.usage.output;
          usage.total_tokens = response.usage.input + response.usage.output;
        }
        const lead = { role: 'assistant', content: response.text };
        send({ ...header, choices: [{ index: 0, delta: lead, finish_reason: null }] });
      } else answer = response;
      const delta =
        typeof answer === 'string'
          ? { role: 'assistant', content: answer }
          : {
              role: 'assistant',
              tool_calls: answer.map(({ name, args }, i) => ({
                index: i,
                id: 'call_continuity_' + index + '_' + i,
                type: 'function',
                function: { name, arguments: JSON.stringify(args) },
              })),
            };
      send({ ...header, choices: [{ index: 0, delta, finish_reason: null }] });
      send({
        ...header,
        choices: [{ index: 0, delta: {}, finish_reason: typeof answer === 'string' ? 'stop' : 'tool_calls' }],
        usage,
      });
      res.end('data: [DONE]\n\n');
    } catch (error) {
      errors.push(error);
      res.writeHead(400).end('Invalid controlled model request');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing server address');
  const dir = await mkdtemp(join(tmpdir(), 'aw-continuity-oc-'));
  const path = join(dir, 'opencode.json');
  await writeFile(
    path,
    JSON.stringify({
      provider: {
        'aw-continuity': {
          npm: '@ai-sdk/openai-compatible',
          name: 'Controlled',
          options: { baseURL: 'http://127.0.0.1:' + address.port + '/v1', apiKey: 'unused' },
          models: {
            primary: { name: 'Primary', tool_call: true, limit: { context: primaryContext, output } },
          },
        },
        'aw-reviewer': {
          npm: '@ai-sdk/openai-compatible',
          name: 'Secondary',
          options: { baseURL: 'http://127.0.0.1:' + address.port + '/review', apiKey: 'test-only-review' },
          models: {
            manager: { name: 'Manager', tool_call: true, limit: { context: 64000, output: 3000 } },
          },
        },
      },
    }),
  );
  return {
    requests,
    peak: () => peak,
    wire,
    errors,
    env: { ...process.env, OPENCODE_CONFIG: path },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    },
  };
}
