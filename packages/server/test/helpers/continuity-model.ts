import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';

const schema = z.object({
  stream: z.boolean().optional(),
  model: z.string(),
  messages: z.array(z.object({ role: z.string(), content: z.unknown() })),
  tools: z.array(z.object({ function: z.object({ name: z.string() }) })).optional(),
});
type Completion = z.infer<typeof schema>;
type Call = { name: string; args: Record<string, unknown> };
export const controlledModel = 'aw-continuity/primary';
export const managerModel = 'aw-reviewer/manager';
/** 真实 OpenCode 连接的进程内兼容端点，记录线上请求形状；仅供合成数据使用。 */
export async function startContinuityModel(
  respond: (body: Completion) => string | Call[] | Promise<string | Call[]>,
  primaryContext = 16000,
) {
  const requests: Completion[] = [];
  const errors: unknown[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Uint8Array[] = [];
    for await (const chunk of req) chunks.push(chunk);
    try {
      const body = schema.parse(JSON.parse(Buffer.concat(chunks).toString()));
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
      const index = requests.length;
      const answer = await respond(body);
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
      res.setHeader('content-type', 'text/event-stream');
      const send = (event: unknown) => res.write('data: ' + JSON.stringify(event) + '\n\n');
      const header = { ...base, object: 'chat.completion.chunk' };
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
            primary: { name: 'Primary', tool_call: true, limit: { context: primaryContext, output: 3000 } },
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
    errors,
    env: { ...process.env, OPENCODE_CONFIG: path },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    },
  };
}
