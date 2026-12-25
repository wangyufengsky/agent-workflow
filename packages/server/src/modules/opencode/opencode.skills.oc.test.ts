import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SkillName, WORKFLOW_SKILLS } from '@aw/builtin';
import {
  AssistantPage,
  BashPolicy,
  createConversationOp,
  createProjectOp,
  createSkillOp,
  deleteSkillOp,
  ErrorCode,
  exportSkillOp,
  FUNCTIONAL_TEST_NODE,
  FUNCTIONAL_TEST_WORKFLOW_KEY,
  generateSkillOp,
  getOpencodeHeadersOp,
  MCP_APP_TOOLS,
  MCP_ASSISTANT_TOOL_PREFIX,
  MCP_TOOL_PREFIX,
  McpToolName,
  OPENCODE_AGENT_NAME,
  OPENCODE_ASSISTANT_AGENT,
  OPENCODE_FUNCTIONAL_TEST_AGENT,
  PermissionDecision,
  PermissionMode,
  previewSkillOp,
  RECALL_PAGE_MAX_CHARS,
  replyAssistantPermissionOp,
  restartRuntimeOp,
  ServerEventType,
  SessionAgent,
  sendAssistantMessageOp,
  setOpencodeHeadersOp,
  updateSettingsOp,
  updateSkillOp,
} from '@aw/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { testCipher } from '../../../test/helpers/cipher.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { createTestRepo, type TestRepo } from '../../../test/helpers/git.ts';
import { AGENT_SKILLS, assistantPermissionRules, sessionPermissionRules } from './opencode.config.ts';

/**
 * Real opencode 1.19.0 (07 §2). Which skills an agent sees is only visible in what opencode sends the model, so a local
 * OpenAI-compatible server stands in for it (as in `opencode.permissions.oc.test.ts`): it records each request and
 * answers with a short text.
 */
const PROVIDER = 'aw-scripted';
const MODEL = 'scripted';
type ModelRequest = {
  messages: { role: string; content: unknown }[];
  requestHeaders?: IncomingMessage['headers'];
  tools?: Array<{ function: { name: string } }>;
};

async function bodyOf(req: IncomingMessage): Promise<ModelRequest & { stream?: boolean }> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function pagedSkillCall(body: ModelRequest) {
  if (!body.messages.some((m) => m.role === 'user' && JSON.stringify(m.content).includes('PAGED_PROBE'))) return;
  const tools = body.messages.filter((m) => m.role === 'tool');
  const result = tools.at(-1)?.content;
  const name = 'paged';
  if (tools.length === 0) return { action: 'load', name };
  if (typeof result !== 'string') return;
  const offset = /"nextOffset":\s*(\d+)/.exec(result);
  if (offset) return { action: 'load', name, offset: Number(offset[1]) };
  if (result.includes('END_OF_GUIDE')) return { action: 'read', name, path: 'references/tag' };
  if (result.includes('ORIGINAL_TAG')) return { action: 'run', name, path: 'scripts/build.cjs', interpreter: 'node' };
}

/** Records every request; `next` resolves with the next one that offers tools (an agent's turn, not a title). */
function scriptedModel() {
  const documents: ModelRequest[] = [];
  const waiting: Array<(request: ModelRequest) => void> = [];
  const server: Server = createServer((req, res) => {
    void bodyOf(req).then((body) => {
      if (body.tools !== undefined && body.tools.length > 0)
        waiting.shift()?.({ ...body, requestHeaders: req.headers });
      const base = { id: 'chatcmpl-scripted', created: 0, model: MODEL };
      const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
      if (body.stream !== true) {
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
      res.setHeader('content-type', 'text/event-stream');
      const send = (data: unknown) => res.write(`data: ${JSON.stringify(data)}\n\n`);
      const chunk = { ...base, object: 'chat.completion.chunk' };
      const last = body.messages.at(-1);
      const draft = last?.role === 'user' && JSON.stringify(last.content).includes('DRAFT_PACKAGE_PROBE');
      if (draft) documents.push(body);
      const run =
        last?.role === 'user' &&
        JSON.stringify(last.content).includes('RUN_PACKAGE_PROBE') &&
        body.tools?.some((tool) => tool.function.name === MCP_ASSISTANT_TOOL_PREFIX + McpToolName.UserSkill);
      const guide =
        last?.role === 'user' &&
        JSON.stringify(last.content).includes('LOAD_BUILTIN_PROBE') &&
        body.tools?.some((tool) => tool.function.name === MCP_ASSISTANT_TOOL_PREFIX + MCP_APP_TOOLS);
      const paged = pagedSkillCall(body);
      const delta = guide
        ? {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'call_builtin',
                type: 'function',
                function: {
                  name: MCP_ASSISTANT_TOOL_PREFIX + MCP_APP_TOOLS,
                  arguments: JSON.stringify({ action: 'describe', query: SkillName.TaskRequirement }),
                },
              },
            ],
          }
        : run || paged
          ? {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: `call_probe_${body.messages.length}`,
                  type: 'function',
                  function: {
                    name: MCP_ASSISTANT_TOOL_PREFIX + McpToolName.UserSkill,
                    arguments: JSON.stringify(
                      paged ?? {
                        action: 'run',
                        name: 'daily',
                        path: 'scripts/build.cjs',
                        interpreter: 'node',
                      },
                    ),
                  },
                },
              ],
            }
          : {
              role: 'assistant',
              content: draft
                ? JSON.stringify({
                    files: [
                      { path: 'SKILL.md', content: skillFile('daily').replace('Body.', 'VERSION_SELECTED') },
                      { path: 'references/tag', content: 'CHOICE_A' },
                      {
                        path: 'scripts/build.cjs',
                        content:
                          "const fs=require('node:fs');fs.copyFileSync('references/tag',require('node:path').join(process.env.AW_OUTPUT_DIR,'choice.txt'))",
                      },
                    ],
                  })
                : 'done',
            };
      send({ ...chunk, choices: [{ index: 0, delta, finish_reason: null }] });
      send({
        ...chunk,
        choices: [{ index: 0, delta: {}, finish_reason: run || guide || paged ? 'tool_calls' : 'stop' }],
        usage,
      });
      res.end('data: [DONE]\n\n');
    });
  });
  return {
    server,
    documents,
    next: () => new Promise<ModelRequest>((resolve) => waiting.push(resolve)),
  };
}

const skillFile = (name: string) => `---\nname: ${name}\ndescription: Use when testing.\n---\n\nBody.\n`;

let model: ReturnType<typeof scriptedModel>;
let t: TestApp;
let repo: TestRepo;
beforeAll(async () => {
  model = scriptedModel();
  await new Promise<void>((resolve) => model.server.listen(0, '127.0.0.1', resolve));
  const configFile = join(await mkdtemp(join(tmpdir(), 'aw-oc-skills-')), 'opencode.json');
  await writeFile(
    configFile,
    JSON.stringify({
      provider: {
        [PROVIDER]: {
          npm: '@ai-sdk/openai-compatible',
          name: 'Scripted',
          options: {
            baseURL: `http://127.0.0.1:${(model.server.address() as AddressInfo).port}/v1`,
            apiKey: 'unused',
          },
          models: { [MODEL]: { name: 'Scripted', tool_call: true } },
        },
      },
    }),
  );
  t = await createTestApp({
    realOpencode: true,
    cipher: testCipher,
    env: { ...process.env, OPENCODE_CONFIG: configFile },
  });
  await t.app.start(t.port);
  repo = await createTestRepo({
    files: {
      '.agents/skills/repo-agents/SKILL.md': skillFile('repo-agents'),
      '.claude/skills/repo-claude/SKILL.md': skillFile('repo-claude'),
    },
  });
});
afterAll(async () => {
  await t.close();
  await new Promise((resolve) => model.server.close(resolve));
});

/** One turn of `agent` in the repository: the request opencode sends the model for it. */
async function turnOf(
  agent: string,
  permission: Parameters<TestApp['app']['services']['opencode']['createSession']>[0]['permission'],
  directory = repo.path,
  text = 'hello',
  response?: Promise<ModelRequest>,
) {
  const opencode = t.app.services.opencode;
  const sessionId = await opencode.createSession({
    directory,
    title: `skills · ${agent}`,
    agent,
    permission,
  });
  const request = response ?? model.next();
  await opencode.prompt({
    sessionId,
    directory,
    agent,
    model: { providerId: PROVIDER, modelId: MODEL },
    text,
  });
  return request;
}

function offeredSkills(body: ModelRequest): string[] {
  // OpenCode advertises Skill availability in a separate section of its system message.
  const list = /<available_skills>(.*?)<\/available_skills>/.exec(JSON.stringify(body))?.[1];
  return list === undefined
    ? []
    : [...list.matchAll(/<name>([^<]+)<\/name>/g)].flatMap((match) => (match[1] === undefined ? [] : [match[1]]));
}

describe('@opencode 内置 skill（41）', () => {
  it('opencode 找到应用自带的 skill，不扫描仓库里 .agents 与 .claude 下的 skill（D206、D207）', async () => {
    const { data } = await t.app.services.runtime.sdk().app.skills({ directory: repo.path }, { throwOnError: true });
    const names = data.map((skill) => skill.name);
    expect(names).toEqual(expect.arrayContaining(Object.values(SkillName)));
    expect(names).not.toContain('repo-agents');
    expect(names).not.toContain('repo-claude');
  });

  it('每个 agent 发给模型的请求里只有分配给它的 skill，没有分配的没有 skill 工具（D207）', async () => {
    const agents = [
      ...Object.values(SessionAgent).map((base) => ({
        agent: OPENCODE_AGENT_NAME[base],
        skills: AGENT_SKILLS[base],
        permission: sessionPermissionRules(base, BashPolicy.Auto),
      })),
      { agent: OPENCODE_ASSISTANT_AGENT, skills: [], permission: assistantPermissionRules() },
    ];
    // One after another: a request is attributed to the only agent whose turn is running.
    for (const { agent, skills, permission } of agents) {
      const body = await turnOf(agent, permission);
      const tools = (body.tools ?? []).map((tool) => tool.function.name);
      const seen = offeredSkills(body);
      if (
        agent === OPENCODE_AGENT_NAME[SessionAgent.Planner] ||
        agent === OPENCODE_AGENT_NAME[SessionAgent.Executor] ||
        agent === OPENCODE_AGENT_NAME[SessionAgent.Reviewer]
      )
        expect(tools).toContain(MCP_TOOL_PREFIX + McpToolName.UserSkill);
      expect({ agent, skillTool: tools.includes('skill'), seen: seen.toSorted() }).toEqual({
        agent,
        skillTool: skills.length > 0,
        seen: [...skills].toSorted(),
      });
    }
  });
  it('功能测试导入会话只看到专用 Skill，不能通过命令、文件或浏览器操作测试目标', async () => {
    const body = await turnOf(
      OPENCODE_FUNCTIONAL_TEST_AGENT,
      sessionPermissionRules(SessionAgent.Executor, BashPolicy.Auto, {
        functionalTestNode: FUNCTIONAL_TEST_NODE.Import,
      }),
    );
    const tools = (body.tools ?? []).map((tool) => tool.function.name);
    const seen = offeredSkills(body);
    expect(seen.toSorted()).toEqual([...WORKFLOW_SKILLS[FUNCTIONAL_TEST_WORKFLOW_KEY]].toSorted());
    expect(tools).toEqual(expect.arrayContaining(['skill', `${MCP_TOOL_PREFIX}${McpToolName.ReadAttachment}`]));
    for (const tool of ['bash', 'edit', 'read', `${MCP_TOOL_PREFIX}${McpToolName.BrowserOpen}`]) {
      expect(tools).not.toContain(tool);
    }
  });
  it('浏览器测试会话可以读取识图 Skill 并调用识图工具', async () => {
    const body = await turnOf(
      OPENCODE_AGENT_NAME[SessionAgent.Executor],
      sessionPermissionRules(SessionAgent.Executor, BashPolicy.Auto, {
        browserTestSubmit: McpToolName.BrowserSubmitReport,
      }),
    );
    expect(body.tools?.map((tool) => tool.function.name)).toEqual(
      expect.arrayContaining(['skill', `${MCP_TOOL_PREFIX}${McpToolName.AnalyzeImage}`]),
    );
  });
});

it('真实 OpenCode 向模型发送多个自定义请求头，重启后移除已删除的头', async () => {
  const items = [
    { name: 'X-Workflow-Client', secret: false, value: 'agent-workflow' },
    { name: 'X-Workflow-Key', secret: true, value: 'fixture-header-secret' },
    { name: 'Authorization', secret: true, value: 'Bearer fixture-override' },
  ];
  expect((await t.call(setOpencodeHeadersOp, { items })).status).toBe(200);
  expect((await t.call(getOpencodeHeadersOp, {})).body.items).toEqual([
    items[0],
    { name: 'X-Workflow-Key', secret: true },
    { name: 'Authorization', secret: true },
  ]);
  expect((await t.call(restartRuntimeOp, {})).body.status).toBe('ready');
  const send = () => turnOf(OPENCODE_ASSISTANT_AGENT, assistantPermissionRules());
  const first = await send();
  expect(first.requestHeaders).toMatchObject({
    'x-workflow-client': 'agent-workflow',
    'x-workflow-key': 'fixture-header-secret',
    authorization: 'Bearer fixture-override',
  });
  expect(JSON.stringify(await t.app.services.runtime.sdk().config.get()).includes('fixture-header-secret')).toBe(false);
  const other = await createTestRepo();
  const worker = await turnOf(
    OPENCODE_AGENT_NAME[SessionAgent.Executor],
    sessionPermissionRules(SessionAgent.Executor, BashPolicy.Auto),
    other.path,
  );
  expect(worker.requestHeaders?.['x-workflow-key']).toBe('fixture-header-secret');
  await t.call(setOpencodeHeadersOp, { items: [] });
  expect((await t.call(restartRuntimeOp, {})).body.status).toBe('ready');
  const after = await send();
  expect(after.requestHeaders).not.toHaveProperty('x-workflow-key');
  expect(after.requestHeaders).not.toHaveProperty('x-workflow-client');
  expect(after.requestHeaders?.authorization).toBe('Bearer unused');
});
it('同名目录在原生清单中合为一项，未授权包不出现在角色清单，保留内置来源', async () => {
  for (const marker of ['alpha', 'beta']) {
    const project = await createTestRepo({
      files: {
        '.opencode/skills/daily/SKILL.md': skillFile('daily').replace('Body.', marker),
        '.opencode/skill/daily/SKILL.md': skillFile('daily').replace('Body.', marker + '-old'),
        [`.opencode/skills/${SkillName.TaskRequirement}/SKILL.md`]: skillFile(SkillName.TaskRequirement).replace(
          'Body.',
          marker + '-shadow',
        ),
      },
    });
    const { data } = await t.app.services.runtime.sdk().app.skills({ directory: project.path }, { throwOnError: true });
    const initial = model.next();
    const next = model.next();
    await t.call(updateSettingsOp, { 'ai.defaultModel': PROVIDER + '/' + MODEL });
    const { body: added } = await t.call(createProjectOp, { repoPath: project.path });
    const { body: conversation } = await t.call(createConversationOp, { projectId: added.id });
    const done = waitForEvent(
      t.app.events,
      ServerEventType.AssistantUpdated,
      (c) => c.id === conversation.id && !c.busy,
      60000,
    );
    expect(
      (
        await t.call(sendAssistantMessageOp, {
          id: conversation.id,
          context: { page: AssistantPage.Home, params: {} },
          text: 'LOAD_BUILTIN_PROBE',
        })
      ).status,
    ).toBe(200);
    await done;
    const first = await initial;
    expect(offeredSkills(first)).toEqual([]);
    expect(first.tools?.map((t) => t.function.name)).toContain(MCP_ASSISTANT_TOOL_PREFIX + MCP_APP_TOOLS);
    expect(first.tools?.map((t) => t.function.name)).not.toContain('skill');
    expect(JSON.stringify(first.messages)).not.toContain('Use when testing.');
    const tool = JSON.stringify((await next).messages.filter((m) => m.role === 'tool'));
    expect(tool).toContain('# Writing the requirement');
    expect(tool).not.toContain(marker + '-shadow');
    expect(data.filter((s) => s.name === 'daily')).toMatchObject([{ content: expect.stringContaining(marker) }]);
  }
});

it('真实 OpenCode 无工具生成目录包，ZIP 重导入后由助手授权运行本项目副本，另一项目无权选用', async () => {
  await t.call(updateSettingsOp, { 'ai.defaultModel': PROVIDER + '/' + MODEL });
  const { body: project } = await t.call(createProjectOp, { repoPath: repo.path });
  const { body: other } = await t.call(createProjectOp, { repoPath: (await createTestRepo()).path });
  const draft = await t.call(generateSkillOp, {
    requestId: randomUUID(),
    instruction: 'DRAFT_PACKAGE_PROBE',
    materials: ['生成一份文件，保留示例和脚本。', 'token=private-value', '/Users/private/demo'],
  });
  expect(draft.status, JSON.stringify(draft.body)).toBe(200);
  const document = model.documents.at(-1);
  expect(document?.tools ?? []).toEqual([]);
  expect(JSON.stringify(document?.messages)).not.toMatch(/private-value|Users\/private/);
  const saved = await t.call(createSkillOp, {
    source: draft.body.source,
    files: draft.body.files,
    projectId: other.id,
  });
  const zip = await t.call(exportSkillOp, { id: saved.body.id, version: 1 });
  expect((await t.call(deleteSkillOp, { id: saved.body.id })).status).toBe(204);
  const imported = (await t.call(previewSkillOp, { input: zip.body })).body.items[0];
  if (!imported) throw new Error('Missing imported package');
  const { body: skill } = await t.call(createSkillOp, {
    projectId: project.id,
    source: imported.source,
    files: imported.files,
  });
  const send = (id: string) =>
    t.call(sendAssistantMessageOp, {
      id,
      context: { page: AssistantPage.Home, params: {} },
      text: 'RUN_PACKAGE_PROBE',
      skillIds: [skill.id],
    });
  const { body: c } = await t.call(createConversationOp, {
    projectId: project.id,
    permissionMode: PermissionMode.Ask,
  });
  const asked = waitForEvent(
    t.app.events,
    ServerEventType.AssistantUpdated,
    (v) => v.id === c.id && v.pendingPermissions.length === 1,
    60000,
  );
  const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (v) => v.id === c.id && !v.busy, 60000);
  const first = model.next();
  expect((await send(c.id)).status).toBe(200);
  expect(JSON.stringify((await first).messages)).toContain('VERSION_SELECTED');
  const approval = (await asked).pendingPermissions[0];
  if (!approval) throw new Error('Missing permission');
  expect(approval.patterns.join(' ')).toContain('scripts/build.cjs');
  await t.call(replyAssistantPermissionOp, {
    id: c.id,
    permissionId: approval.permissionId,
    reply: PermissionDecision.Once,
  });
  await idle;
  expect(await readFile(t.app.services.assistant.fileOf(c.id, 'choice.txt'), 'utf8')).toBe('CHOICE_A');
  const { body: second } = await t.call(createConversationOp, { projectId: other.id });
  expect((await send(second.id)).body).toMatchObject({ error: { code: ErrorCode.SkillAssistantDisabled } });
});

it('真实 OpenCode 按 nextOffset 加载大包末段，读取资料并运行审批前选定的版本', async () => {
  await t.call(updateSettingsOp, { 'ai.defaultModel': `${PROVIDER}/${MODEL}` });
  const name = 'paged';
  const source = skillFile(name).replace('Body.', `${'文'.repeat(RECALL_PAGE_MAX_CHARS + 1)}END_OF_GUIDE`);
  const files = (tag: string) => [
    { path: 'references/tag', data: Buffer.from(tag).toString('base64') },
    {
      path: 'scripts/build.cjs',
      data: Buffer.from(
        "const fs=require('node:fs');fs.copyFileSync('references/tag',require('node:path').join(process.env.AW_OUTPUT_DIR,'proof.txt'))",
      ).toString('base64'),
    },
  ];
  const { body: skill } = await t.call(createSkillOp, { source, files: files('ORIGINAL_TAG') });
  const {
    body: { id },
  } = await t.call(createConversationOp, { permissionMode: PermissionMode.Ask });
  const asked = waitForEvent(
    t.app.events,
    ServerEventType.AssistantUpdated,
    (c) => c.id === id && c.pendingPermissions.length === 1,
    60000,
  );
  const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy, 60000);
  const requests = Array.from({ length: 4 }, () => model.next());
  const response = await t.call(sendAssistantMessageOp, {
    id,
    text: 'PAGED_PROBE',
    context: { page: AssistantPage.Home, params: {} },
    skillIds: [skill.id],
  });
  expect(response.status).toBe(200);
  const [first, start, end, resource] = (await Promise.all(requests)).map((r) => JSON.stringify(r.messages));
  expect(first).toContain('Required: paged (v1)');
  expect(first).not.toContain('END_OF_GUIDE');
  expect(start).toContain('nextOffset');
  expect(end).toContain('END_OF_GUIDE');
  expect(resource).toContain('ORIGINAL_TAG');
  const [approval] = (await asked).pendingPermissions;
  if (!approval) throw new Error('Missing skill approval');
  expect((await t.call(updateSkillOp, { id: skill.id, source, files: files('NEW_TAG') })).body.version).toBe(2);
  await t.call(replyAssistantPermissionOp, { id, permissionId: approval.permissionId, reply: PermissionDecision.Once });
  await idle;
  expect(await readFile(t.app.services.assistant.fileOf(id, 'proof.txt'), 'utf8')).toBe('ORIGINAL_TAG');
});
