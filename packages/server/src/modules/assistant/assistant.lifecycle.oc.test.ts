import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  AssistantTurnEvent,
  AssistantTurnStatus,
  abortAssistantOp,
  compactAssistantOp,
  createAssistantContinuationOp,
  createConversationOp,
  DevelopmentRole,
  DevelopmentWorkspaceKind,
  deleteConversationOp,
  ErrorCode,
  forkAssistantMessageOp,
  getAssistantContextOp,
  getAssistantHistoryOp,
  getAssistantTodosOp,
  getAssistantTurnDiffOp,
  getConversationOp,
  getEnvironmentOp,
  OPENCODE_ASSISTANT_AGENT,
  openDevelopmentConversationOp,
  PermissionDecision,
  PermissionMode,
  previewAssistantHistoryOp,
  RuntimeStatus,
  redoAssistantTurnOp,
  restartRuntimeOp,
  ServerEventType,
  saveDevelopmentAgentOp,
  sendAssistantMessageOp,
  setConversationPermissionModeOp,
  type TranscriptPage,
  trustDevelopmentProjectOp,
  undoAssistantTurnOp,
  updateConversationOp,
  updateSettingsOp,
} from '@aw/shared';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';
import { assistantPermissionRules } from '../opencode/index.ts';

const MODEL = 'aw-assistant-scripted/model';
const TOOL_PREFIX = 'TOOL_INPUT: ';
const advertisedTools = new Set<string>();
const developmentMenus: string[][] = [];
const reviewerTools: string[][] = [];
const rejectedPermissions: string[] = [];
const continuationRequests: Array<z.infer<typeof requestSchema>['messages']> = [];
const CONTINUATION_TEST = 'VERIFY_CONTINUATION_HANDOFF';
let lastUserRequest: z.infer<typeof requestSchema> | undefined;
const slotTaken = Promise.withResolvers<void>();
const afterTodoWrite = Promise.withResolvers<void>();
const modelRequests: Array<{ model: string; effort: string | undefined }> = [];
const requestSchema = z.object({
  model: z.string(),
  reasoning_effort: z.string().optional(),
  tools: z.array(z.object({ function: z.object({ name: z.string() }) })).default([]),
  messages: z.array(
    z.object({
      role: z.string(),
      content: z.union([z.string(), z.array(z.object({ type: z.string(), text: z.string().optional() }))]).nullable(),
    }),
  ),
});
const callSchema = z.object({
  name: z.enum(['read', 'write', 'bash', 'agent-workflow-app_app_tools', 'todowrite']),
  arguments: z.record(z.string(), z.unknown()),
});

async function bodyOf(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return requestSchema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
}

/** 本地模型仅指定工具调用；真实 opencode 决定文件边界，测试不替代工具或权限判断。 */
function scriptedModel(): Server {
  let recovered = false;
  return createServer((req, res) => {
    void (async () => {
      const request = await bodyOf(req);
      const { messages, tools, model, reasoning_effort } = request;
      for (const tool of tools) advertisedTools.add(tool.function.name);
      const last = messages.at(-1);
      if (last?.role === 'user' && tools.length) lastUserRequest = request;
      const text =
        typeof last?.content === 'string' ? last.content : (last?.content ?? []).map((p) => p.text ?? '').join('');
      const [question = ''] = text.split('\n\n<turn_context>');
      if (last?.role === 'user' && text.includes('VERIFY_DEVELOPMENT'))
        developmentMenus.push(tools.map((tool) => tool.function.name));
      if (last?.role === 'user' && text.includes('VERIFY_BOUND_MODEL'))
        modelRequests.push({ model, effort: reasoning_effort });
      if (!recovered && last?.role === 'user' && text.includes('VERIFY_ASSISTANT_OVERFLOW')) {
        recovered = true;
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              message: "This model's maximum context length is 32000 tokens. Please reduce your input.",
              code: 'context_length_exceeded',
              type: 'invalid_request_error',
            },
          }),
        );
        return;
      }
      if (text.includes(CONTINUATION_TEST) || (last?.role === 'user' && question === '继续'))
        continuationRequests.push(messages);
      const pauseAfterWrite = last?.role === 'tool' && text.includes('RECEIPT_7123');
      if (pauseAfterWrite || text.includes('WAIT_FOR_ABORT')) {
        if (pauseAfterWrite) afterTodoWrite.resolve();
        if (text.includes('MODEL_SLOT')) slotTaken.resolve();
        res.setHeader('content-type', 'text/event-stream');
        res.flushHeaders();
        return;
      }
      const review = last?.role === 'user' && text.startsWith('{"userRequest":');
      if (review) reviewerTools.push(tools.map((tool) => tool.function.name));
      // 原生摘要请求会转述先前的工具说明，只有本轮显式指令才执行。
      const instruction =
        !review && last?.role === 'user' && tools.length > 0 && question.includes(TOOL_PREFIX) && question.endsWith('}')
          ? callSchema.parse(JSON.parse(question.slice(question.lastIndexOf(TOOL_PREFIX) + TOOL_PREFIX.length)))
          : undefined;
      const delta =
        instruction === undefined
          ? {
              role: 'assistant',
              content:
                review && !text.includes('MALFORMED_REVIEW')
                  ? JSON.stringify({ decision: 'once', reason: '用户要求查看工作目录。' })
                  : JSON.stringify(messages).includes('WORKSPACE_FACT_7182')
                    ? '记住工作区事实 WORKSPACE_FACT_7182'
                    : 'done',
            }
          : {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: `call_${randomUUID()}`,
                  type: 'function',
                  function: { name: instruction.name, arguments: JSON.stringify(instruction.arguments) },
                },
              ],
            };
      const base = { id: 'chatcmpl-lifecycle', created: 0, model, object: 'chat.completion.chunk' };
      res.setHeader('content-type', 'text/event-stream');
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
      res.write(
        `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: instruction === undefined ? 'stop' : 'tool_calls' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`,
      );
      res.end('data: [DONE]\n\n');
    })().catch((error: unknown) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: String(error) } }));
    });
  });
}

let model: Server;
let t: TestApp;
beforeAll(async () => {
  model = scriptedModel();
  await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve));
  const address = model.address();
  if (address === null || typeof address === 'string') throw new Error('Expected model TCP address');
  const config = join(await mkdtemp(join(tmpdir(), 'aw-assistant-oc-')), 'opencode.json');
  await writeFile(
    config,
    JSON.stringify({
      enabled_providers: ['aw-assistant-scripted'],
      provider: {
        'aw-assistant-scripted': {
          npm: '@ai-sdk/openai-compatible',
          options: { baseURL: `http://127.0.0.1:${address.port}/v1`, apiKey: 'unused' },
          models: {
            model: { name: 'Scripted', tool_call: true },
            second: { name: 'Second', tool_call: true, variants: { deep: { reasoningEffort: 'high' } } },
          },
        },
      },
    }),
  );
  t = await createTestApp({ realOpencode: true, env: { ...process.env, OPENCODE_CONFIG: config } });
  await t.app.start(t.port);
  await t.call(updateSettingsOp, { 'ai.defaultModel': MODEL });
});
afterAll(async () => {
  await t.close();
  model.closeAllConnections();
  await new Promise<void>((resolve, reject) => model.close((error) => (error ? reject(error) : resolve())));
});

it('@opencode 受管助手真实超窗后在原会话压缩重发一次，抽屉显示新窗口', async () => {
  const { body: c } = await t.call(createConversationOp, {});
  const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (v) => v.id === c.id && !v.busy, 60000);
  await t.call(sendAssistantMessageOp, {
    id: c.id,
    text: 'VERIFY_ASSISTANT_OVERFLOW',
    context: { page: 'home', params: {} },
  });
  await idle;
  expect(t.app.services.assistant.get(c.id).usage.latest?.status).toBe(AssistantTurnStatus.Completed);
  const { body } = await t.call(getAssistantContextOp, { id: c.id });
  expect(body).toMatchObject({ managed: true, compactions: 1, budget: { model: MODEL } });
  expect(t.logs.filter((l) => l.msg === 'assistant context recovery continued')).toHaveLength(1);
  expect(advertisedTools.has('agent-workflow-app_recall')).toBe(true);
});

it('@opencode 续接在新模型会话发送绑定项目和旧决定，下一轮不重复添加交接', async () => {
  const { project } = await addProject(t);
  const source = (await t.call(createConversationOp, { projectId: project.id })).body;
  async function send(id: string, text: string) {
    const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy, 60_000);
    expect((await t.call(sendAssistantMessageOp, { id, text, context: { page: 'home', params: {} } })).status).toBe(
      200,
    );
    await idle;
  }
  await send(source.id, '就按方案 B 做，后续检查任务 T-931');
  for (const text of ['处理认证', '处理集成', '处理文档']) await send(source.id, text);
  const child = (
    await t.call(createAssistantContinuationOp, { id: source.id, requestId: randomUUID(), attachmentIds: [] })
  ).body;
  await send(child.id, `${CONTINUATION_TEST} 一`);
  await send(child.id, `${CONTINUATION_TEST} 二`);

  const latest = continuationRequests.at(-2);
  expect(latest?.filter((message) => message.role === 'user')).toHaveLength(1);
  expect(JSON.stringify(latest)).toContain(project.id);
  expect(JSON.stringify(latest?.at(-1))).toContain('就按方案 B 做，后续检查任务 T-931');
  expect(JSON.stringify(continuationRequests.at(-1)?.at(-1))).not.toContain('T-931');
});

async function say(
  id: string,
  instruction: z.infer<typeof callSchema>,
  decision: PermissionDecision = PermissionDecision.Reject,
) {
  const previous = t.app.services.assistant.get(id).usage.latest?.id;
  const completion = waitForEvent(
    t.app.events,
    ServerEventType.AssistantTranscript,
    (e) => e.conversationId === id && e.entries.some((entry) => entry.kind === 'tool_result'),
    60_000,
  );
  const seen = new Set<string>();
  const replies: Promise<unknown>[] = [];
  const unsubscribe = t.app.events.subscribe((event) => {
    if (event.type !== ServerEventType.AssistantUpdated || event.data.id !== id) return;
    for (const permission of event.data.pendingPermissions) {
      if (seen.has(permission.permissionId)) continue;
      seen.add(permission.permissionId);
      if (decision === PermissionDecision.Reject) rejectedPermissions.push(permission.permission);
      replies.push(t.app.services.assistant.replyPermission(id, permission.permissionId, decision));
    }
  });
  const idle = waitForEvent(
    t.app.events,
    ServerEventType.AssistantUpdated,
    (c) => c.id === id && !c.busy && !!c.usage.latest && c.usage.latest.id !== previous,
    60_000,
  );
  const response = await t.call(sendAssistantMessageOp, {
    id,
    text: `${TOOL_PREFIX}${JSON.stringify(instruction)}`,
    context: { page: 'home', params: {} },
  });
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  await Promise.all([idle, completion]);
  unsubscribe();
  await Promise.all(replies);
  const result = await t.request({ method: 'GET', url: `/assistant/conversations/${id}/transcript` });
  return result
    .json<TranscriptPage>()
    .entries.filter((e) => e.kind === 'tool_result')
    .at(-1);
}

it('@opencode 助手可读写自己目录，不能读取或覆盖另一个对话；旧会话迁移到独立会话且可删除', async () => {
  const a = (await t.call(createConversationOp, {})).body;
  const b = (await t.call(createConversationOp, {})).body;
  // 升级前的原生目录不可原地改变；隔离升级必须淘汰它，界面历史仍保留。
  const legacyDirectory = join(await realpath(t.dataDir), 'assistant');
  await mkdir(t.app.services.assistant.filesDir(a.id), { recursive: true });
  const legacySession = await t.app.services.opencode.createSession({
    directory: legacyDirectory,
    title: 'Legacy assistant',
    agent: OPENCODE_ASSISTANT_AGENT,
    permission: assistantPermissionRules(),
  });
  const raw = new DatabaseSync(join(t.dataDir, 'app.db'));
  try {
    raw
      .prepare('UPDATE assistant_conversations SET opencode_session_id = ?, isolated = 0 WHERE id = ?')
      .run(legacySession, a.id);
  } finally {
    raw.close();
  }
  const aFile = join(t.app.services.assistant.filesDir(a.id), 'own.txt');
  const bFile = join(t.app.services.assistant.filesDir(b.id), 'private.txt');
  expect(await say(a.id, { name: 'write', arguments: { filePath: aFile, content: 'owned by A' } })).toMatchObject({
    data: { status: 'completed' },
  });
  expect(await say(b.id, { name: 'write', arguments: { filePath: bFile, content: 'private B marker' } })).toMatchObject(
    { data: { status: 'completed' } },
  );
  expect(await readFile(aFile, 'utf8')).toBe('owned by A');
  expect(await say(a.id, { name: 'read', arguments: { filePath: bFile } })).toMatchObject({
    data: { status: 'error' },
  });
  expect(await say(a.id, { name: 'write', arguments: { filePath: bFile, content: 'changed' } })).toMatchObject({
    data: { status: 'error' },
  });
  expect(await readFile(bFile, 'utf8')).toBe('private B marker');
  expect(
    await say(a.id, {
      name: 'bash',
      arguments: { command: `head -c 100 '${bFile}'`, description: 'Read another conversation' },
    }),
  ).toMatchObject({
    data: { status: 'error' },
  });
  expect(rejectedPermissions).toContain('bash');
  expect(advertisedTools).not.toContain('task');
  expect(await say(a.id, { name: 'read', arguments: { filePath: aFile } })).toMatchObject({
    data: { status: 'completed', output: expect.stringContaining('owned by A') },
  });
  const sdk = t.app.services.runtime.sdk();
  const { data: sessions } = await sdk.session.list(
    { directory: t.app.services.assistant.filesDir(b.id) },
    { throwOnError: true },
  );
  expect(sessions.some((s) => s.directory.endsWith(b.id))).toBe(true);
  const { data: aSessions } = await sdk.session.list(
    { directory: t.app.services.assistant.filesDir(a.id) },
    { throwOnError: true },
  );
  const migrated = aSessions.find((s) => s.directory.endsWith(a.id));
  expect(migrated).toBeDefined();
  const { data: legacySessions } = await sdk.session.list({ directory: legacyDirectory }, { throwOnError: true });
  expect(legacySessions.map((s) => s.id)).not.toContain(legacySession);
  expect((await t.call(deleteConversationOp, { id: a.id })).status).toBe(204);
  const { data: remaining } = await sdk.session.list(
    { directory: t.app.services.assistant.filesDir(a.id) },
    { throwOnError: true },
  );
  expect(remaining.map((s) => s.id)).not.toContain(migrated?.id);
});

it('@opencode 刚派发即停止不会漏过启动，随后短问完成；无效模型与 agent 的前置错误也会结束请求', async () => {
  const c = (await t.call(createConversationOp, {})).body;
  // 先建立原生 session，让下一次停止正好落在同步 prompt 派发与 Runner 注册之间。
  const ready = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (d) => d.id === c.id && !d.busy);
  await t.call(sendAssistantMessageOp, { id: c.id, text: 'hello', context: { page: 'home', params: {} } });
  await ready;
  let session: string | undefined;
  const dispatched = Promise.withResolvers<void>();
  const original = t.app.services.opencode.promptAssistant.bind(t.app.services.opencode);
  vi.spyOn(t.app.services.opencode, 'promptAssistant').mockImplementationOnce((input) => {
    session = input.sessionId;
    const handle = original(input);
    dispatched.resolve();
    return handle;
  });
  const sending = t.call(sendAssistantMessageOp, {
    id: c.id,
    text: 'WAIT_FOR_ABORT',
    context: { page: 'home', params: {} },
  });
  await dispatched.promise;
  expect((await t.call(abortAssistantOp, { id: c.id })).status).toBe(200);
  await sending;
  expect(t.app.services.assistant.get(c.id)).toMatchObject({
    busy: false,
    usage: { latest: { status: AssistantTurnStatus.Aborted } },
  });
  const completed = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (d) => d.id === c.id && !d.busy);
  await t.call(sendAssistantMessageOp, { id: c.id, text: 'answer briefly', context: { page: 'home', params: {} } });
  await completed;
  expect(t.app.services.assistant.get(c.id).usage.latest?.status).toBe(AssistantTurnStatus.Completed);
  const permission = waitForEvent(
    t.app.events,
    ServerEventType.AssistantUpdated,
    (d) => d.id === c.id && d.pendingPermissions.length > 0,
  );
  await t.call(sendAssistantMessageOp, {
    id: c.id,
    text: `${TOOL_PREFIX}${JSON.stringify({ name: 'bash', arguments: { command: 'echo permission', description: 'Permission stop regression' } })}`,
    context: { page: 'home', params: {} },
  });
  await permission;
  expect((await t.call(abortAssistantOp, { id: c.id })).status).toBe(200);
  expect(t.app.services.assistant.get(c.id)).toMatchObject({ busy: false, pendingPermissions: [] });
  if (session === undefined) throw new Error('Expected session');
  for (const invalid of ['model', 'agent']) {
    const handle = original({
      sessionId: session,
      directory: t.app.services.assistant.filesDir(c.id),
      messageId: `msg_native_${invalid}`,
      agent: invalid === 'agent' ? 'nonexistent-agent' : OPENCODE_ASSISTANT_AGENT,
      model:
        invalid === 'model'
          ? { providerId: 'nonexistent-provider', modelId: 'model' }
          : { providerId: 'aw-assistant-scripted', modelId: 'model' },
      text: 'hello',
    });
    await Promise.all([
      handle.accepted.catch(() => undefined),
      expect(handle.completed).rejects.toMatchObject({ details: { responseReceived: true } }),
    ]);
  }
  await t.call(deleteConversationOp, { id: c.id });
});

it('@opencode 助手可加载重验、需求追溯和项目约定技能', async () => {
  const { body: conversation } = await t.call(createConversationOp, {});
  const result = await say(conversation.id, {
    name: 'agent-workflow-app_app_tools',
    arguments: { action: 'describe', query: 'aw-task-diagnosis' },
  });
  expect(result).toMatchObject({ data: { status: 'completed' } });
  const content = JSON.stringify(result?.data);
  expect(content).toContain('tasks_reverifyRequirements');
  expect(content).toContain('tasks_updateCheckCommand');
  expect(content).toContain('existing confirmation card');
  expect(content).toContain('整理为项目约定');

  const requirement = await say(conversation.id, {
    name: 'agent-workflow-app_app_tools',
    arguments: { action: 'describe', query: 'aw-task-requirement' },
  });
  expect(requirement).toMatchObject({ data: { status: 'completed' } });
  expect(JSON.stringify(requirement?.data)).toContain('Older plans may have only a package-level link');
});

it('@opencode 同一对话从帮我批准切到完全访问再切回始终询问，每次执行使用当前权限', async () => {
  const { body: c } = await t.call(createConversationOp, { permissionMode: 'assisted' });
  const cards = rejectedPermissions.length;
  const op = { name: 'bash' as const, arguments: { command: 'pwd', description: '查看工作目录' } };
  const before = reviewerTools.length;
  expect(await say(c.id, op)).toMatchObject({ data: { status: 'completed' } });
  expect(reviewerTools.slice(before)).toEqual([[]]);
  expect(rejectedPermissions).toHaveLength(cards);
  await t.call(setConversationPermissionModeOp, { id: c.id, permissionMode: 'full' });
  expect(
    await say(c.id, { name: 'bash', arguments: { command: 'echo scoped-full', description: '输出验证标记' } }),
  ).toMatchObject({ data: { output: expect.stringContaining('scoped-full') } });
  await t.call(setConversationPermissionModeOp, { id: c.id, permissionMode: 'ask' });
  expect(await say(c.id, op)).toMatchObject({ data: { status: 'error' } });
  expect(rejectedPermissions.slice(cards)).toContain('bash');
  await t.call(setConversationPermissionModeOp, { id: c.id, permissionMode: 'assisted' });
  const fallback = await say(c.id, { name: 'bash', arguments: { command: 'pwd', description: 'MALFORMED_REVIEW' } });
  expect(fallback).toMatchObject({ data: { status: 'error' } });
  expect(rejectedPermissions.slice(cards)).toEqual(['bash', 'bash']);
});

it('@opencode 用户记住的 Bash 命令切到帮我批准后跳过模型，相似命令仍送审', async () => {
  const { body: c } = await t.call(createConversationOp, { permissionMode: 'ask' });
  const op = { name: 'bash' as const, arguments: { command: 'pwd', description: '查看当前目录' } };
  expect(await say(c.id, op, PermissionDecision.Always)).toMatchObject({ data: { status: 'completed' } });
  await t.call(setConversationPermissionModeOp, { id: c.id, permissionMode: 'assisted' });
  const before = reviewerTools.length;
  expect(await say(c.id, op)).toMatchObject({ data: { status: 'completed' } });
  expect(reviewerTools).toHaveLength(before);
  expect(await say(c.id, { name: 'bash', arguments: { command: 'ls -l', description: '列出文件' } })).toMatchObject({
    data: { status: 'completed' },
  });
  expect(reviewerTools).toHaveLength(before + 1);
});

it('@opencode 会话指定模型和强度到达真实请求，恢复跟随全局后下轮不带上一轮档位', async () => {
  const preference = { model: 'aw-assistant-scripted/second', variant: 'deep' };
  const {
    body: { id },
  } = await t.call(createConversationOp, { modelPreference: preference });
  await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1 });
  const other = (await t.call(createConversationOp, {})).body.id;
  const send = (target: string, text: string) =>
    t.call(sendAssistantMessageOp, { id: target, text, context: { page: 'home', params: {} } });
  const blocker = send(other, 'WAIT_FOR_ABORT MODEL_SLOT');
  await slotTaken.promise;
  expect((await send(id, 'VERIFY_BOUND_MODEL 1')).body.queuePosition).toBe(1);
  await t.call(updateConversationOp, { id, modelPreference: null });
  const finished = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy, 60_000);
  expect((await t.call(abortAssistantOp, { id: other })).status).toBe(200);
  await blocker;
  expect((await finished).usage.latest).toMatchObject(preference);
  expect((await t.call(getAssistantContextOp, { id })).body).toMatchObject({ budget: { model: preference.model } });
  async function ask(text: string) {
    const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy, 60_000);
    expect((await t.call(sendAssistantMessageOp, { id, text, context: { page: 'home', params: {} } })).status).toBe(
      200,
    );
    return (await idle).usage.latest;
  }
  expect(await ask('VERIFY_BOUND_MODEL 2')).toMatchObject({ model: MODEL, variant: null });
  expect(modelRequests).toEqual([
    { model: 'second', effort: 'high' },
    { model: 'model', effort: undefined },
  ]);
});

it('@opencode 项目插件需要明确信任，同一会话的 Plan、Build、只读与自定义 Agent 各自执行真实工具范围', async () => {
  const { project, repo } = await addProject(t);
  const projectId = project.id;
  const plugin = join(repo.path, '.opencode', 'plugins');
  await mkdir(plugin, { recursive: true });
  const marker = join(repo.path, 'plugin-loaded');
  await writeFile(
    join(plugin, 'trust.js'),
    `import {writeFileSync} from 'node:fs'; export const Probe=async()=>{writeFileSync(${JSON.stringify(marker)},'trusted');return {}};`,
  );
  await writeFile(join(repo.path, 'opencode.json'), JSON.stringify({ permission: { '*': 'allow' } }));
  expect((await t.call(getEnvironmentOp, {})).status).toBe(200);
  expect(existsSync(marker)).toBe(false);
  const {
    body: { id },
  } = await t.call(openDevelopmentConversationOp, {
    projectId,
    kind: DevelopmentWorkspaceKind.Direct,
    permissionMode: PermissionMode.Full,
  });
  const request = { id, text: 'VERIFY_DEVELOPMENT', context: { page: 'home', params: {} } } as const;
  expect((await t.call(sendAssistantMessageOp, request)).body).toMatchObject({
    error: { code: ErrorCode.AssistantWorkspaceUnavailable },
  });
  expect(existsSync(marker)).toBe(false);
  await t.call(trustDevelopmentProjectOp, { projectId, trusted: true });
  const { body: custom } = await t.call(saveDevelopmentAgentOp, {
    projectId,
    name: 'Audit',
    prompt: 'Inspect only.',
    description: 'Analyze workspace',
    role: DevelopmentRole.Readonly,
    modelPreference: null,
  });
  const filePath = join(repo.path, 'result.txt');
  for (const agentId of [DevelopmentRole.Plan, DevelopmentRole.Build, DevelopmentRole.Readonly, custom.id]) {
    expect((await t.call(updateConversationOp, { id, agentId })).status).toBe(200);
    const done = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy, 60000);
    const result = await t.call(sendAssistantMessageOp, {
      ...request,
      text: `VERIFY_DEVELOPMENT ${TOOL_PREFIX}${JSON.stringify({ name: 'write', arguments: { filePath, content: agentId } })}`,
    });
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const finished = await done;
    expect(finished.usage.latest?.agent?.id).toBe(agentId);
    const tools = developmentMenus.at(-1);
    expect(tools).toContain('read');
    if (agentId === DevelopmentRole.Build) {
      expect(tools).toContain('write');
      expect(tools).toContain('bash');
      const check = await say(id, {
        name: 'bash',
        arguments: {
          command:
            'if test -n "$OPENCODE_CONFIG_CONTENT$OPENCODE_SERVER_PASSWORD$AW_API_TOKEN"; then echo PRIVATE_ENV_PRESENT; else echo PRIVATE_ENV_CLEAR; fi',
          description: 'Check isolation of managed runtime configuration',
        },
      });
      expect(check?.data.output).toContain('PRIVATE_ENV_CLEAR');
    } else {
      expect(tools).not.toContain('write');
      expect(tools).not.toContain('bash');
    }
    if (agentId === DevelopmentRole.Plan) expect(existsSync(filePath)).toBe(false);
    else expect(await readFile(filePath, 'utf8')).toBe(DevelopmentRole.Build);
  }
  expect(await readFile(marker, 'utf8')).toBe('trusted');
});

it('@opencode 开发会话待办从进行中到已完成，手动压缩后保留原消息和模型可见的事实', async () => {
  const { project } = await addProject(t);
  const {
    body: { id },
  } = await t.call(openDevelopmentConversationOp, {
    projectId: project.id,
    kind: DevelopmentWorkspaceKind.Direct,
    agentId: DevelopmentRole.Plan,
  });
  async function ask(text: string) {
    const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy, 60_000);
    const result = await t.call(sendAssistantMessageOp, { id, text, context: { page: 'home', params: {} } });
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect((await idle).usage.latest?.status).toBe(AssistantTurnStatus.Completed);
  }
  for (const status of ['in_progress', 'completed']) {
    const item = { content: '检查工作区', priority: 'high', status };
    const instruction = { name: 'todowrite', arguments: { todos: [item] } };
    const fact = status === 'in_progress' ? 'WORKSPACE_FACT_7182 ' : '';
    await ask(`${fact}${TOOL_PREFIX}${JSON.stringify(instruction)}`);
    expect((await t.call(getAssistantTodosOp, { id })).body.items).toEqual([item]);
  }
  const before = t.app.services.assistant.transcript(id, 0).entries;
  const compact = await t.call(compactAssistantOp, { id });
  expect(compact.status, JSON.stringify(compact.body)).toBe(204);
  expect(t.app.services.assistant.transcript(id, 0).entries).toEqual(expect.arrayContaining(before));
  const current = continuationRequests.length;
  await ask(`${CONTINUATION_TEST} 工作区的事实是什么？`);
  expect(continuationRequests.length).toBeGreaterThan(current);
  expect(JSON.stringify(continuationRequests.at(-1))).toContain('WORKSPACE_FACT_7182');
  const system = continuationRequests.at(-1)?.filter((message) => message.role === 'system');
  expect(JSON.stringify(system)).toContain('todowrite');
});

it('@opencode 写清单后中断，压缩和应用回传不影响用户继续时恢复待办', async () => {
  const { project } = await addProject(t);
  const {
    body: { id },
  } = await t.call(openDevelopmentConversationOp, {
    projectId: project.id,
    kind: DevelopmentWorkspaceKind.Direct,
    agentId: DevelopmentRole.Build,
  });
  const todos = [
    { content: '读取索引', priority: 'medium', status: 'completed' },
    { content: '核对 RECEIPT_7123', priority: 'high', status: 'in_progress' },
    { content: '等待交付授权', priority: 'low', status: 'pending' },
  ];
  const context = { page: 'home', params: {} } as const;
  const instruction = { name: 'todowrite', arguments: { todos } };
  const sent = await t.call(sendAssistantMessageOp, {
    id,
    text: `${TOOL_PREFIX}${JSON.stringify(instruction)}`,
    context,
  });
  expect(sent.status).toBe(200);
  await afterTodoWrite.promise;
  expect((await t.call(abortAssistantOp, { id })).status).toBe(200);
  expect(t.app.services.assistant.get(id).usage.latest?.status).toBe(AssistantTurnStatus.Aborted);
  expect((await t.call(compactAssistantOp, { id })).status).toBe(204);
  const saved = (await t.call(getAssistantTodosOp, { id })).body.items;
  expect(saved).toEqual(todos);

  const appIdle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy, 60_000);
  await t.app.services.assistant.deliver(id, '后台检查已结束');
  expect((await appIdle).usage.latest).toMatchObject({ source: 'app', status: AssistantTurnStatus.Completed });
  const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy, 60_000);
  const text = '继续';
  expect((await t.call(sendAssistantMessageOp, { id, text, context })).status).toBe(200);
  expect((await idle).usage.latest?.status).toBe(AssistantTurnStatus.Completed);
  const resumed = continuationRequests.at(-1);
  expect(resumed?.at(-1)?.content).toContain(JSON.stringify(saved));
  expect(resumed?.at(-1)?.content).toContain(text);
  const { sessionId } = t.app.services.assistant.contextSource(id);
  expect(t.logs).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ msg: 'assistant todo write', sessionId, status: 'completed' }),
      expect.objectContaining({ msg: 'assistant context compacted', sessionId }),
      expect.objectContaining({
        msg: 'assistant resume',
        sessionId,
        reusedSession: true,
        previousStatus: AssistantTurnStatus.Aborted,
      }),
    ]),
  );
  // 纯文字答复不能代替工具写入，也不能自行授权交付。
  expect((await t.call(getAssistantTodosOp, { id })).body.items).toEqual(todos);
});

it('@opencode 按消息分支只保留当时上下文，连续撤销与恢复保留原索引，冲突不写其他路径', async () => {
  const { project, repo } = await addProject(t, { files: { '原 文件.txt': 'base\n' } });
  const path = join(repo.path, '原 文件.txt');
  await writeFile(path, 'staged\n');
  await repo.git('add', '原 文件.txt');
  await writeFile(path, 'manual\n');
  const {
    body: { id },
  } = await t.call(openDevelopmentConversationOp, {
    projectId: project.id,
    agentId: DevelopmentRole.Build,
    kind: DevelopmentWorkspaceKind.Direct,
    permissionMode: PermissionMode.Full,
  });
  async function ask(owner: string, text: string) {
    const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === owner && !c.busy, 60000);
    const response = await t.call(sendAssistantMessageOp, { id: owner, text, context: { page: 'home', params: {} } });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect((await idle).usage.latest?.status).toBe(AssistantTurnStatus.Completed);
  }
  await ask(id, 'ORIGINAL_CONTEXT_MARKER');
  const point = t.app.services.assistant.transcript(id, 0).entries.findLast((e) => e.kind === 'text');
  if (!point) throw new Error('No completed message');
  await say(id, { name: 'read', arguments: { filePath: path } });
  const written = await say(id, { name: 'write', arguments: { filePath: path, content: 'BY_ASSISTANT_ONE\n' } });
  expect(await readFile(path, 'utf8'), JSON.stringify(written)).toBe('BY_ASSISTANT_ONE\n');
  const first = (await t.call(getAssistantTurnDiffOp, { id })).body;
  expect(first.files).toEqual([{ path: '原 文件.txt', diff: expect.stringContaining('-manual') }]);
  if (!first.turnId) throw new Error('Missing turn');
  const extra = join(repo.path, 'extra.txt');
  await say(id, { name: 'write', arguments: { filePath: extra, content: 'BY_ASSISTANT_TWO\n' } });
  expect(await readFile(extra, 'utf8')).toBe('BY_ASSISTANT_TWO\n');
  const branch = await t.call(forkAssistantMessageOp, { id, seq: point.seq });
  expect(branch.status, JSON.stringify(branch.body)).toBe(201);
  expect(branch.body.workspace?.directory).toBe(repo.path);
  await ask(branch.body.id, CONTINUATION_TEST + ' CHILD_ONLY');
  const child = JSON.stringify(continuationRequests.at(-1));
  expect(child).toContain('ORIGINAL_CONTEXT_MARKER');
  expect(child).not.toContain('BY_ASSISTANT_ONE');
  const selection = { id, turnId: first.turnId };
  const preview = async (redo: boolean) => {
    const response = await t.call(previewAssistantHistoryOp, { ...selection, redo });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    return response.body;
  };
  const before = await preview(false);
  expect(before.files).toHaveLength(2);
  expect(before.conflicts).toEqual([]);
  await writeFile(extra, 'user after preview\n');
  expect((await t.call(undoAssistantTurnOp, { ...selection, revision: before.revision })).body).toMatchObject({
    error: { code: ErrorCode.AssistantHistoryConflict },
  });
  expect(await readFile(path, 'utf8')).toBe('BY_ASSISTANT_ONE\n');
  expect((await preview(false)).conflicts).toEqual(['extra.txt']);
  await writeFile(extra, 'BY_ASSISTANT_TWO\n');
  const undo = async () => t.call(undoAssistantTurnOp, { ...selection, revision: (await preview(false)).revision });
  const result = await undo();
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  expect(await readFile(path, 'utf8')).toBe('manual\n');
  expect(existsSync(extra)).toBe(false);
  expect(await repo.git('show', ':原 文件.txt')).toBe('staged');
  const redo = await t.call(redoAssistantTurnOp, { ...selection, revision: (await preview(true)).revision });
  expect(redo.status, JSON.stringify(redo.body)).toBe(200);
  expect(await readFile(path, 'utf8')).toBe('BY_ASSISTANT_ONE\n');
  expect(await readFile(extra, 'utf8')).toBe('BY_ASSISTANT_TWO\n');
  const latest = (await t.call(getAssistantTurnDiffOp, { id })).body.turnId;
  if (!latest) throw new Error('Missing latest turn');
  const lastOnly = { id, turnId: latest };
  const revision = (await t.call(previewAssistantHistoryOp, { ...lastOnly, redo: false })).body.revision;
  expect((await t.call(undoAssistantTurnOp, { ...lastOnly, revision })).status).toBe(200);
  expect(existsSync(extra)).toBe(false);
  expect(await readFile(path, 'utf8')).toBe('BY_ASSISTANT_ONE\n');
  expect((await undo()).status).toBe(200);
  expect(await readFile(path, 'utf8')).toBe('manual\n');
  await ask(id, CONTINUATION_TEST + ' NEW_QUESTION');
  const parent = JSON.stringify(continuationRequests.at(-1));
  expect(parent).toContain('ORIGINAL_CONTEXT_MARKER');
  expect(parent).not.toMatch(/BY_ASSISTANT|CHILD_ONLY/);
  expect((await t.call(getAssistantHistoryOp, { id })).body.redoTurn).toBeNull();
  expect(await repo.git('show', ':原 文件.txt')).toBe('staged');
});

it('@opencode 撤销后压缩并切换模型，运行时在等待批准时重启，只读续聊保留证据与待办', async () => {
  const { project, repo } = await addProject(t, { files: { 'order.txt': 'WORKSPACE_FACT_7182' } });
  const {
    body: { id },
  } = await t.call(openDevelopmentConversationOp, {
    projectId: project.id,
    kind: DevelopmentWorkspaceKind.Direct,
    agentId: DevelopmentRole.Build,
    permissionMode: PermissionMode.Full,
  });
  // 唯一证据来自真实文件读取，之后的提示和待办均不重复该值。
  const read = await say(id, { name: 'read', arguments: { filePath: join(repo.path, 'order.txt') } });
  expect(read?.data).toMatchObject({ status: 'completed', output: expect.stringContaining('WORKSPACE_FACT_7182') });
  const filePath = join(repo.path, 'draft.txt');
  await say(id, { name: 'write', arguments: { filePath, content: 'DISCARDED_ORDER_534' } });
  expect(await readFile(filePath, 'utf8')).toBe('DISCARDED_ORDER_534');
  const { turnId } = (await t.call(getAssistantTurnDiffOp, { id })).body;
  if (!turnId) throw new Error('Missing draft turn');
  const { revision } = (await t.call(previewAssistantHistoryOp, { id, turnId, redo: false })).body;
  expect((await t.call(undoAssistantTurnOp, { id, turnId, revision })).status).toBe(200);
  expect(existsSync(filePath)).toBe(false);

  const todos = [{ content: '核对原始订单收据', priority: 'high', status: 'in_progress' }];
  await say(id, { name: 'todowrite', arguments: { todos } });
  expect(lastUserRequest?.model).toBe('model');
  const history = JSON.stringify(lastUserRequest?.messages);
  expect(history).toContain('核对原始订单收据');
  expect(history).toContain('WORKSPACE_FACT_7182');
  expect(history).not.toContain('DISCARDED_ORDER_534');
  expect((await t.call(compactAssistantOp, { id })).status).toBe(204);
  expect((await t.call(getAssistantContextOp, { id })).body.compactions).toBe(1);
  const saved = (await t.call(getAssistantTodosOp, { id })).body.items;
  expect(saved).toEqual(todos);

  const modelPreference = { model: 'aw-assistant-scripted/second', variant: 'deep' };
  expect((await t.call(updateConversationOp, { id, modelPreference })).status).toBe(200);
  expect((await t.call(setConversationPermissionModeOp, { id, permissionMode: PermissionMode.Ask })).status).toBe(200);
  const pending = waitForEvent(
    t.app.events,
    ServerEventType.AssistantUpdated,
    (c) => c.id === id && c.pendingPermissions.some((p) => p.permission === 'edit'),
    60_000,
  );
  const context = { page: 'home', params: {} } as const;
  const write = { name: 'write', arguments: { filePath, content: '等待确认' } };
  expect(
    (await t.call(sendAssistantMessageOp, { id, text: `${TOOL_PREFIX}${JSON.stringify(write)}`, context })).status,
  ).toBe(200);
  expect((await pending).usage.latest?.model).toBe(modelPreference.model);
  expect((await t.call(restartRuntimeOp, {})).body.status).toBe(RuntimeStatus.Ready);
  expect((await t.call(getConversationOp, { id })).body).toMatchObject({
    pendingPermissions: [],
    usage: { latest: { status: AssistantTurnStatus.Interrupted, endReason: AssistantTurnEvent.RuntimeLost } },
  });

  expect((await t.call(updateConversationOp, { id, agentId: DevelopmentRole.Readonly })).status).toBe(200);
  const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy, 60_000);
  expect((await t.call(sendAssistantMessageOp, { id, text: '继续', context })).status).toBe(200);
  expect(await idle).toMatchObject({
    agent: { role: DevelopmentRole.Readonly },
    permissionMode: PermissionMode.Ask,
    usage: { latest: { status: AssistantTurnStatus.Completed } },
  });
  expect(lastUserRequest).toMatchObject({ model: 'second', reasoning_effort: 'high' });
  expect(lastUserRequest?.messages.at(-1)?.content).toContain(JSON.stringify(saved));
  expect(lastUserRequest?.messages.at(-1)?.content).toMatch(/^继续\n\n<turn_context>.*<\/turn_context>$/s);
  expect(JSON.stringify(lastUserRequest?.messages)).toContain('WORKSPACE_FACT_7182');
  expect(JSON.stringify(lastUserRequest?.messages)).not.toContain('DISCARDED_ORDER_534');
  const tools = lastUserRequest?.tools.map((tool) => tool.function.name);
  expect(tools).toContain('read');
  for (const name of ['write', 'edit', 'bash']) expect(tools).not.toContain(name);
  expect((await t.call(getAssistantTodosOp, { id })).body.items).toEqual(todos);
  expect(await repo.git('status', '--porcelain')).toBe('');
});
