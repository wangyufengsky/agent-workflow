import { mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { SkillName } from '@aw/builtin';
import {
  AssistantPage,
  AssistantTurnStatus,
  BashPolicy,
  createConversationOp,
  MCP_APP_TOOLS,
  MCP_ASSISTANT_TOOL_PREFIX,
  OPENCODE_AGENT_NAME,
  ServerEventType,
  SessionAgent,
  sendAssistantMessageOp,
  TranscriptEntryKind,
  updateSettingsOp,
} from '@aw/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { createTestRepo, type TestRepo } from '../../../test/helpers/git.ts';
import { host } from '../../core/platform.ts';
import { sessionPermissionRules } from './opencode.config.ts';

// 内网场景。执行者仍走原生 skill 的文件枚举，主会话从 AW 目录读取内置方法。
// 同一环境中禁用外部下载，不从 PATH 或旧缓存借用 rg。
const PROVIDER = 'aw-scripted';
const MODEL = 'scripted';
const APP_TOOLS = MCP_ASSISTANT_TOOL_PREFIX + MCP_APP_TOOLS;
const ASK_MAIN = 'load the requirement guide';

type ChatMessage = { role: string; content: string | Array<{ type: string; text?: string }> | null };

async function bodyOf(
  req: IncomingMessage,
): Promise<{ messages: ChatMessage[]; tools?: Array<{ function: { name: string } }>; stream?: boolean }> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    if (!Buffer.isBuffer(chunk)) throw new Error('Expected the raw request body');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

const textOf = (message: ChatMessage) =>
  typeof message.content === 'string' ? message.content : (message.content ?? []).map((p) => p.text ?? '').join('');

function scriptedModel() {
  const native = Promise.withResolvers<string>();
  const main = Promise.withResolvers<string>();
  const offered: { native: string[]; main: string[] } = { native: [], main: [] };
  const server: Server = createServer((req, res) => {
    void bodyOf(req).then(({ messages, tools, stream }) => {
      const last = messages.at(-1);
      const assistant = messages.some((m) => m.role === 'user' && textOf(m).includes(ASK_MAIN));
      if (last?.role === 'tool') (assistant ? main : native).resolve(textOf(last));
      const call = tools !== undefined && tools.length > 0 && last?.role === 'user';
      if (call) offered[assistant ? 'main' : 'native'] = tools.map((tool) => tool.function.name);
      const delta = call
        ? {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'call_skill',
                type: 'function',
                function: assistant
                  ? {
                      name: APP_TOOLS,
                      arguments: JSON.stringify({ action: 'describe', query: SkillName.TaskRequirement }),
                    }
                  : { name: 'skill', arguments: JSON.stringify({ name: SkillName.OfflineNetwork }) },
              },
            ],
          }
        : { role: 'assistant', content: 'done' };
      const finish = call ? 'tool_calls' : 'stop';
      const base = { id: 'chatcmpl-scripted', created: 0, model: MODEL };
      const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
      if (stream !== true) {
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            ...base,
            object: 'chat.completion',
            choices: [{ index: 0, message: delta, finish_reason: finish }],
            usage,
          }),
        );
        return;
      }
      res.setHeader('content-type', 'text/event-stream');
      const send = (data: unknown) => res.write(`data: ${JSON.stringify(data)}\n\n`);
      const chunk = { ...base, object: 'chat.completion.chunk' };
      send({ ...chunk, choices: [{ index: 0, delta, finish_reason: null }] });
      send({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: finish }], usage });
      res.end('data: [DONE]\n\n');
    });
  });
  return { server, offered, native: native.promise, main: main.promise };
}

let model: ReturnType<typeof scriptedModel>;
let t: TestApp;
let repo: TestRepo;
beforeAll(async () => {
  model = scriptedModel();
  await new Promise<void>((resolve) => model.server.listen(0, '127.0.0.1', resolve));
  const address = model.server.address();
  if (!address || typeof address === 'string') throw new Error('Expected the scripted provider on a TCP port');
  const scratch = await mkdtemp(join(tmpdir(), 'aw-oc-ripgrep-'));
  const configFile = join(scratch, 'opencode.json');
  await writeFile(
    configFile,
    JSON.stringify({
      provider: {
        [PROVIDER]: {
          npm: '@ai-sdk/openai-compatible',
          name: 'Scripted',
          options: {
            baseURL: `http://127.0.0.1:${address.port}/v1`,
            apiKey: 'unused',
          },
          models: { [MODEL]: { name: 'Scripted', tool_call: true } },
        },
      },
    }),
  );
  // The app's ripgrep: this machine's, linked into a directory of its own.
  const dirs = host.pathDirs(process.env);
  const rg = host.findExecutable('rg', dirs);
  if (rg === undefined) throw new Error('these tests need rg on PATH to stand in for the bundled one');
  const ripgrepDir = join(scratch, 'ripgrep');
  await mkdir(ripgrepDir);
  await symlink(rg, join(ripgrepDir, 'rg'));
  t = await createTestApp({
    realOpencode: true,
    configEnv: { AW_RIPGREP_DIR: ripgrepDir },
    env: {
      ...process.env,
      OPENCODE_CONFIG: configFile,
      // No rg of the machine's, none downloaded before (opencode keeps it in its cache), and GitHub out of reach.
      PATH: dirs.filter((dir) => host.findExecutable('rg', [dir]) === undefined).join(delimiter),
      XDG_CACHE_HOME: join(scratch, 'cache'),
      OPENCODE_DISABLE_MODELS_FETCH: '1',
      HTTPS_PROXY: 'http://127.0.0.1:9',
      HTTP_PROXY: 'http://127.0.0.1:9',
      NO_PROXY: '127.0.0.1,localhost',
    },
  });
  await t.app.start(t.port);
  repo = await createTestRepo();
});
afterAll(async () => {
  await t.close();
  await new Promise((resolve) => model.server.close(resolve));
});

describe('@opencode 应用自带 ripgrep（D213）', () => {
  it('本机没有 rg 也下载不了时，执行者用应用自带的 rg 加载原生 skill', async () => {
    const agent = OPENCODE_AGENT_NAME[SessionAgent.Executor];
    const opencode = t.app.services.opencode;
    const sessionId = await opencode.createSession({
      directory: repo.path,
      title: 'ripgrep · skill',
      agent,
      permission: sessionPermissionRules(SessionAgent.Executor, BashPolicy.Auto),
    });
    await opencode.prompt({
      sessionId,
      directory: repo.path,
      agent,
      model: { providerId: PROVIDER, modelId: MODEL },
      text: 'load the skill',
    });
    const answer = await model.native;
    expect(model.offered.native).toContain('skill');
    expect(answer).not.toContain('ripgrep');
    expect(answer).toContain(SkillName.OfflineNetwork);
    expect(answer).toContain('# Working without the internet');
  });

  it('主会话在相同离线环境按需加载原需求指南，不暴露原生 skill', async () => {
    expect((await t.call(updateSettingsOp, { 'ai.defaultModel': `${PROVIDER}/${MODEL}` })).status).toBe(200);
    const { id } = (await t.call(createConversationOp, {})).body;
    const done = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy, 60_000);
    expect(
      (await t.call(sendAssistantMessageOp, { id, context: { page: AssistantPage.Home, params: {} }, text: ASK_MAIN }))
        .status,
    ).toBe(200);
    expect((await done).usage.latest?.status).toBe(AssistantTurnStatus.Completed);
    expect(model.offered.main).toContain(APP_TOOLS);
    expect(model.offered.main).not.toContain('skill');
    const answer = await model.main;
    expect(answer).not.toContain('ripgrep');
    const entries = t.app.services.assistant.transcript(id, 0).entries;
    const calls = entries.filter((e) => e.kind === TranscriptEntryKind.ToolCall);
    expect(calls).toMatchObject([
      { data: { tool: APP_TOOLS, input: { action: 'describe', query: SkillName.TaskRequirement } } },
    ]);
    // 目录按名称查询，响应契约返回指南正文和可调用的操作定义。
    expect(JSON.parse(answer)).toMatchObject({
      guide: expect.stringContaining('# Writing the requirement'),
      tools: expect.arrayContaining([
        expect.objectContaining({ name: 'tasks_create', inputSchema: expect.objectContaining({ type: 'object' }) }),
      ]),
    });
  });
});
