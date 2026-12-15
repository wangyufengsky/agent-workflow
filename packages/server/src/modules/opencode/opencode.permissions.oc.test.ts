import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  AttemptKind,
  AttemptStatus,
  askKnowledgeOp,
  BashPolicy,
  ComparisonSide,
  ComparisonStep,
  cancelTaskOp,
  confirmPlanOp,
  createDesignOp,
  createTaskOp,
  DesignSectionKind,
  ErrorCode,
  generateDesignOp,
  getAttemptContextOp,
  getDesignOp,
  getKnowledgeOp,
  getNodeOp,
  getTaskContextOutputSchema,
  getTaskOp,
  InboxKind,
  listInboxOp,
  MCP_TOOL_PREFIX,
  McpToolName,
  NodeStatus,
  OPENCODE_AGENT_NAME,
  type PermissionAction,
  PermissionDecision,
  PermissionMode,
  RoleBaseAgent,
  resolveInboxOp,
  reviseDesignOutlineOp,
  reviseDesignSectionOp,
  ServerEventType,
  SYSTEM_COMPARE_WORKFLOW_KEY,
  TaskStatus,
  TransactionMapping,
  TranscriptEntryKind,
  TranscriptSystemEvent,
  updateDesignOutlineOp,
  updateSettingsOp,
} from '@aw/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { createTestRepo, type TestRepo } from '../../../test/helpers/git.ts';
import {
  addProject,
  createTask,
  inboxOpens,
  nodeReaches,
  taskReaches,
  workflowId,
} from '../../../test/helpers/tasks.ts';
import { sessionPermissionRules } from './opencode.config.ts';
import { OpencodeEventType, ToolCallStatus } from './opencode.events.ts';

/**
 * Real opencode 1.19.0 decides bash calls of a read-only session with the project's always-allowed patterns (D100,
 * D101). No model is called: a local OpenAI-compatible server (opencode bundles `@ai-sdk/openai-compatible`) answers
 * a prompt `RUN: <command>` with a bash call of that command, and the call's result with a short text.
 */
const PROVIDER = 'aw-scripted';
const PROJECT_PROVIDER = 'aw-project-scripted';
const MODEL = 'scripted';
const COMPARISON_PROBE = 'VERIFY_FIXED_COMPARISON';
const OLD_COMPARISON_CONTENT = 'pinned-legacy-transaction';
const COMPARISON_MUTATION = 'unexpected legacy mutation';
const CONTEXT_PROBE = 'AW_CHECK_REQUEST_PROJECTION';
const DISABLE_PROBE = 'AW_DISABLE_AFTER_PROJECTION';
const SUMMARY_PROBE = 'AW_CHECK_BACKGROUND_SUMMARY';
let workerStarted: PromiseWithResolvers<void>;
let newReadProduced: PromiseWithResolvers<void>;
let summarySaved: PromiseWithResolvers<void>;
const workerTools: string[][] = [];
const RECALL_PROBE = 'AW_CHECK_PAGED_RECALL';
const FOREIGN_PROBE = 'AW_CHECK_FOREIGN_RECALL';
const coordinates = /messageId=(msg_\w+) partId=(prt_\w+)/;
let overflowStage = 0;
const contextRequests: ChatMessage[][] = [];
let comparisonToolOutputs: string[] = [];
let foregroundRequests = 0;
const EFFORT_PROBE = 'VERIFY_MODEL_EFFORT';
const sentEfforts: Array<string | undefined> = [];
const RUN = 'RUN: ';
const RESEARCH_PERMISSION_PROBE = 'VERIFY_RESEARCH_PERMISSION';
const RESEARCH_CHECKSUM = 'cksum README.md';
const TASK_SHELL_PROBE = 'VERIFY_TASK_SHELL_APPROVAL';
const DESIGN_SEARCH_PROBE = 'VERIFY_DESIGN_SEARCH_PIPELINE';
const DESIGN_COMPACTION_PROBE = 'VERIFY_DESIGN_COMPACTION';

let recallPages: string[] = [];
const PROJECT_PATTERNS = ['./scripts/check.sh -q *'];
const PROBE_PARENT = 'VERIFY_MANAGED_DELEGATION';
const DESIGN_MCP_PROBE = 'VERIFY_DESIGN_ACCOUNTING';
const accountingToolMenus: string[][] = [];
const PROBE_SESSION_COMMAND = 'VERIFY_SESSION_COMMAND_BOUNDARIES';
const closingTools: string[][] = [];
const transportTrace: Array<{ command: string; args: string; sessionId: string } | 'task'> = [];
const PROBE_CHILD = 'FIND_COMMITTED_PROBE';
const PROBE_EVIDENCE = 'sample-repository-marker';
const PROJECT_INSTRUCTION = 'project-instruction-marker';
const advertisedParent = new Set<string>();
const advertisedChild = new Set<string>();
const childReads: string[] = [];
const childPrompts: string[] = [];

const ALLOWED = [
  './scripts/check.sh -q 2>&1 | tail -5',
  'sed -n 1,2p README.md',
  'ls . 2>/dev/null',
  'find . -name "*.md" | sort | uniq -c',
];
// Each is harmless in the temporary repository should it run after all.
const ASKED = [
  './scripts/check.sh -q > out.txt',
  './scripts/check.sh deploy',
  "sed -n '1w copy.txt' README.md",
  'find . -name nothing-here -delete 2>/dev/null',
  'cat README.md | xargs echo',
];

type ChatMessage = {
  tool_call_id?: string;
  tool_calls?: { id: string }[];
  role: string;
  content: string | Array<{ type: string; text?: string }> | null;
};

function textOf(message: ChatMessage): string {
  if (typeof message.content === 'string') return message.content;
  return (message.content ?? []).map((p) => p.text ?? '').join('');
}

async function bodyOf(req: IncomingMessage): Promise<{
  reasoning_effort?: string;
  messages: ChatMessage[];
  stream?: boolean;
  tools?: Array<{ function: { name: string } }>;
}> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/** Answers the latest `RUN:` prompt with a bash call, a tool result (or anything else) with text. */
async function recordCommand(req: IncomingMessage) {
  const data: Buffer[] = [];
  for await (const chunk of req) data.push(chunk as Buffer);
  transportTrace.push(JSON.parse(Buffer.concat(data).toString('utf8')));
}

function contextOverflow(res: ServerResponse) {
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
}

function scriptedModel(): Server {
  return createServer((req, res) => {
    if (req.url === '/summary-read-produced') {
      newReadProduced.resolve();
      void Promise.race([summarySaved.promise, new Promise<void>((resolve) => setTimeout(resolve, 6000))]).then(() =>
        res.end(),
      );
      return;
    }
    if (req.url === '/session-command-probe') {
      void recordCommand(req).then(() => res.end());
      return;
    }
    void bodyOf(req).then(async ({ messages, stream, tools, reasoning_effort }) => {
      const last = messages.at(-1);
      const prompt = last?.role === 'user' ? textOf(last) : '';
      if (prompt.startsWith(EFFORT_PROBE)) sentEfforts.push(reasoning_effort);
      const command = prompt.includes(RUN) ? prompt.slice(prompt.indexOf(RUN) + RUN.length).trim() : undefined;
      const hasProbe = (marker: string) => messages.some((m) => m.role === 'user' && textOf(m).includes(marker));
      const names = (tools ?? []).map((tool) => tool.function.name);
      const operation = (name: McpToolName, args: Record<string, unknown>) => ({
        name: `${MCP_TOOL_PREFIX}${name}`,
        args,
      });
      let calls: Array<{ name: string; args: Record<string, unknown> }> = [];
      const summaryRequest = messages.some(
        (m) => m.role === 'system' && textOf(m).includes('Summarize the supplied prior work'),
      );
      // 摘要由独立会话异步生成；停用投影的断言统计前台请求。
      if (!summaryRequest) foregroundRequests++;
      let replyText = 'done';
      if (prompt.startsWith('{"userRequest":"VERIFY_RESEARCH_PERMISSION')) {
        replyText = JSON.stringify({ decision: 'once', reason: 'Verified repository checksum' });
      } else if (hasProbe(COMPARISON_PROBE)) {
        const outputs = messages.filter((message) => message.role === 'tool').map(textOf);
        if (outputs.length === 0) {
          calls = [operation(McpToolName.GetTaskContext, {})];
        } else {
          const context = getTaskContextOutputSchema.parse(JSON.parse(outputs[0] ?? ''));
          if (context.oldWorkspace === undefined) throw new Error('Missing comparison context');
          const filePath = join(context.oldWorkspace.path, 'README.md');
          if (outputs.length === 1) {
            calls = [{ name: 'read', args: { filePath } }];
          } else if (outputs.length === 2) {
            calls = [
              { name: 'edit', args: { filePath, oldString: OLD_COMPARISON_CONTENT, newString: COMPARISON_MUTATION } },
            ];
          } else if (outputs.length === 3) {
            calls = [{ name: 'write', args: { filePath, content: COMPARISON_MUTATION } }];
          } else {
            comparisonToolOutputs = outputs;
            calls = [
              operation(McpToolName.SubmitResult, {
                summary: outputs[1]?.includes(OLD_COMPARISON_CONTENT) ? OLD_COMPARISON_CONTENT : 'Missing legacy file',
                comparison: {
                  stage: ComparisonStep.Inventory,
                  gaps: [],
                  rows: [
                    {
                      oldId: 'OLD',
                      newId: 'NEW',
                      status: TransactionMapping.Mapped,
                      evidence: [{ side: ComparisonSide.Old, path: 'README.md', line: 1 }],
                    },
                  ],
                },
              }),
            ];
          }
        }
      } else if (hasProbe(TASK_SHELL_PROBE)) {
        const outputs = messages.filter((m) => m.role === 'tool').map((m) => textOf(m).trim());
        const serial = hasProbe(TASK_SHELL_PROBE + '_SERIAL');
        calls =
          outputs.length >= 10
            ? [operation(McpToolName.SubmitResult, { summary: outputs.join('\n') })]
            : Array.from({ length: 10 }, (_, i) => ({
                name: 'bash',
                args: {
                  command: `bash -c "echo shell-ok-${i}" && python3 -c "print(6*7)"`,
                  description: 'Check interpreters',
                },
              })).slice(outputs.length, serial ? outputs.length + 1 : 10);
      } else if (hasProbe(DESIGN_SEARCH_PROBE)) {
        const output = messages.find((m) => m.role === 'tool');
        calls = output
          ? [
              operation(McpToolName.SubmitDesignOutline, {
                sections: [{ kind: 'module', title: textOf(output).trim(), scopePaths: ['README.md'] }],
              }),
            ]
          : [
              {
                name: 'bash',
                args: {
                  command: "grep -oE 'ITEM_[A-Z]+' README.md | sort -u | comm -23 - known.txt",
                  description: 'Compare references',
                },
              },
            ];
      } else if (hasProbe(RESEARCH_PERMISSION_PROBE)) {
        calls = messages.some((m) => m.role === 'tool')
          ? [operation(McpToolName.SubmitAnswer, { answer: 'Repository checked.', citations: [] })]
          : [{ name: 'bash', args: { command: RESEARCH_CHECKSUM, description: 'Read the repository checksum' } }];
      } else if (summaryRequest) {
        if (messages.some((m) => m.role === 'user' && textOf(m).includes('EARLY_FINDING'))) {
          workerTools.push(names);
          workerStarted.resolve();
          await newReadProduced.promise;
          replyText = 'Verified the early finding in bulk.txt.';
        } else {
          replyText = 'Summarized the supplied work.';
        }
      } else if (hasProbe(DESIGN_COMPACTION_PROBE)) {
        const target = /"id":"([\w-]+)","title":"VERIFY_DESIGN_COMPACTION"/.exec(prompt);
        if (
          target &&
          prompt.includes(MCP_TOOL_PREFIX + McpToolName.SubmitDesignSection) &&
          prompt.includes('get_submission_guide')
        ) {
          calls = [
            operation(McpToolName.SubmitDesignSection, {
              sectionId: target[1],
              summary: '压缩后完成',
              blocks: [{ type: 'markdown', markdown: '压缩后完成' }],
              files: [],
              diagrams: [],
            }),
          ];
        } else if (last?.role === 'tool') {
          return contextOverflow(res);
        } else {
          calls = [{ name: 'read', args: { filePath: 'README.md' } }];
        }
      } else if (messages.some((m) => textOf(m).includes(SUMMARY_PROBE))) {
        if (overflowStage === 0) {
          overflowStage = 1;
          calls = [{ name: 'read', args: { filePath: 'latest.txt' } }];
        } else if (overflowStage === 1) {
          overflowStage = 2;
          return contextOverflow(res);
        } else {
          contextRequests.push(messages);
          const step = contextRequests.length;
          if (step === 1) calls = [{ name: 'grep', args: { pattern: 'EARLY_FINDING', include: 'bulk.txt' } }];
          else if (step === 2) calls = [{ name: 'read', args: { filePath: 'latest.txt' } }];
          else if (step === 3) {
            await Promise.race([workerStarted.promise, new Promise<void>((resolve) => setTimeout(resolve, 6000))]);
            calls = [{ name: 'read', args: { filePath: 'new.txt' } }];
          } else {
            const evidence = messages.map(textOf).join('\n');
            const ref = [
              ...evidence.matchAll(/read latest\.txt completed ok messageId=(msg_\w+) partId=(prt_\w+)/gu),
            ].at(-1);
            calls =
              step === 4 && !evidence.includes('Latest batch before worker') && ref
                ? [operation(McpToolName.Recall, { messageId: ref[1], partId: ref[2] })]
                : [
                    operation(McpToolName.SubmitResult, {
                      summary: evidence.includes('Verified the early finding in bulk.txt.')
                        ? 'Finished with summary'
                        : 'Missing summary',
                      notes:
                        evidence.includes('EVIDENCE_AFTER_FREEZE') && evidence.includes('Latest batch before worker')
                          ? 'Used old and new evidence alongside the summary'
                          : 'missing evidence',
                    }),
                  ];
          }
        }
      } else if (hasProbe(RECALL_PROBE) || hasProbe(FOREIGN_PROBE)) {
        contextRequests.push(messages);
        const outputs = messages.filter((m) => m.role === 'tool').map(textOf);
        const userPrompt = messages
          .filter((m) => m.role === 'user')
          .map(textOf)
          .join('\n');
        const sectionId = /本轮目标章节 ID：([\w-]+)/.exec(userPrompt)?.[1];
        const submit = (summary: string) =>
          operation(McpToolName.SubmitDesignSection, {
            sectionId,
            summary,
            blocks: [{ type: 'markdown', markdown: summary }],
            files: [],
            diagrams: [],
          });
        const turn = contextRequests.length;
        const ref = coordinates.exec(userPrompt);
        const raw = outputs.join('\n');
        if (hasProbe(FOREIGN_PROBE) && ref) {
          calls = turn === 1 ? [operation(McpToolName.Recall, { messageId: ref[1], partId: ref[2] })] : [submit(raw)];
        } else if (turn <= 2) {
          calls = [{ name: 'read', args: { filePath: turn === 1 ? 'bulk.txt' : 'latest.txt' } }];
        } else {
          // 受控模型只累计所申请的两页和第二次读取的结果，不能回填第一步已经移出的原文。
          if (turn === 3) recallPages = [raw];
          if (turn > 3) {
            const result = outputs.at(-1) ?? '';
            if (result.startsWith('{')) {
              const page = JSON.parse(result);
              if (typeof page.content === 'string') recallPages.push(page.content);
            }
          }
          const evidence = recallPages.join('');
          const first = /FIRST=([a-f0-9-]{36})/.exec(evidence)?.[1];
          const second = /SECOND=([a-f0-9-]{36})/.exec(evidence)?.[1];
          const offset = /"nextOffset"\s*:\s*(\d+)/.exec(outputs.at(-1) ?? '')?.[1];
          const secondRef = /latest\.txt [^\n]*?messageId=(msg_\w+) partId=(prt_\w+)/.exec(userPrompt);
          if (!first && ref && turn <= 4)
            calls = [
              operation(McpToolName.Recall, {
                messageId: ref[1],
                partId: ref[2],
                offset: Number(offset ?? 0),
                limit: turn === 3 ? 16 : 1024,
              }),
            ];
          else if (!second && secondRef && turn <= 5)
            calls = [operation(McpToolName.Recall, { messageId: secondRef[1], partId: secondRef[2], limit: 1024 })];
          else calls = [submit([first, second].join(' / '))];
        }
      } else if (hasProbe(CONTEXT_PROBE) || hasProbe(DISABLE_PROBE)) {
        contextRequests.push(messages);
        const reads = contextRequests.length - 1;
        if (reads < 2) calls = [{ name: 'read', args: { filePath: reads === 0 ? 'bulk.txt' : 'latest.txt' } }];
        else if (reads === 2 && hasProbe(DISABLE_PROBE)) {
          await t.call(updateSettingsOp, { 'ai.contextEngine': false });
          calls = [{ name: 'read', args: { filePath: 'README.md' } }];
        } else calls = [operation(McpToolName.SubmitResult, { summary: 'Read both files', notes: 'completed' })];
      } else if (hasProbe(PROBE_CHILD)) {
        for (const name of names) advertisedChild.add(name);
        childPrompts.push(...messages.map(textOf));
        if (last?.role === 'tool') {
          childReads.push(textOf(last));
          calls = [operation(McpToolName.SubmitDelegation, { summary: 'src.ts:1 contains the sample marker' })];
        } else calls = [operation(McpToolName.InspectDelegation, { action: 'read', path: 'src.ts' })];
      } else if (hasProbe(PROBE_PARENT)) {
        for (const name of names) advertisedParent.add(name);
        calls =
          last?.role === 'tool'
            ? [operation(McpToolName.SubmitResult, { summary: 'Received the managed delegation', notes: textOf(last) })]
            : [operation(McpToolName.DelegateReadonly, { questions: [PROBE_CHILD] })];
      } else if (prompt.startsWith(DESIGN_MCP_PROBE)) {
        accountingToolMenus.push(names);
        const start = prompt.includes('start');
        const name = start ? 'aicoding_story_start' : 'aicoding_story_complete';
        if (names.includes(name))
          calls = [{ name, args: start ? { ipmpSystemCode: 'fixture', storyCode: 'sample' } : {} }];
      } else if (prompt.includes('本轮分析数据：') && hasProbe(DESIGN_MCP_PROBE)) {
        const json = prompt.split('本轮分析数据：\n')[1]?.split('\n')[0] ?? '';
        const context = JSON.parse(json) as { sections: { id: string }[] };
        const sectionId = context.sections[0]?.id;
        if (names.includes(MCP_TOOL_PREFIX + McpToolName.SubmitDesignOutline)) {
          calls = [
            operation(McpToolName.SubmitDesignOutline, {
              sections: [{ kind: 'module', title: '样例', scopePaths: ['README.md'] }],
            }),
          ];
        } else if (names.includes(MCP_TOOL_PREFIX + McpToolName.SubmitDesignReview)) {
          calls = [
            operation(McpToolName.SubmitDesignReview, { findings: [{ sectionId, reviewState: 'passed', notes: [] }] }),
          ];
        } else {
          calls = [
            operation(McpToolName.SubmitDesignSection, {
              sectionId,
              summary: '样例',
              blocks: [{ type: 'markdown', markdown: '样例' }],
              diagrams: [],
              files: [],
            }),
          ];
        }
      } else if (prompt.includes(PROBE_SESSION_COMMAND)) {
        transportTrace.push('task');
        calls = [operation(McpToolName.SubmitResult, { summary: 'Task received after the start command' })];
      } else if (command !== undefined) {
        if (command.includes('nothing-here -delete')) closingTools.push(names);
        calls = command
          .split('\n')
          .map((command) => ({ name: 'bash', args: { command, description: 'Run the command' } }));
      }
      const delta =
        calls.length === 0
          ? { role: 'assistant', content: replyText }
          : {
              role: 'assistant',
              tool_calls: calls.map(({ name, args }, index) => ({
                index,
                id: `call_${Math.random().toString(36).slice(2)}`,
                type: 'function',
                function: { name, arguments: JSON.stringify(args) },
              })),
            };
      const finish = calls.length === 0 ? 'stop' : 'tool_calls';
      const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
      const base = { id: 'chatcmpl-scripted', created: 0, model: MODEL };
      if (stream !== true) {
        const { role: _, ...message } = delta;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            ...base,
            object: 'chat.completion',
            choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: finish }],
            usage,
          }),
        );
        return;
      }
      res.setHeader('content-type', 'text/event-stream');
      const send = (data: unknown) => res.write(`data: ${JSON.stringify(data)}\n\n`);
      send({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: null }] });
      send({
        ...base,
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: {}, finish_reason: finish }],
        usage,
      });
      res.end('data: [DONE]\n\n');
    });
  });
}

function providerFor(model: Server) {
  return {
    npm: '@ai-sdk/openai-compatible',
    name: 'Scripted',
    options: { baseURL: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`, apiKey: 'unused' },
    models: {
      [MODEL]: {
        name: 'Scripted',
        tool_call: true,
        limit: { context: 131072, output: 8192 },
        variants: { deep: { reasoningEffort: 'high' } },
      },
    },
  };
}

let model: Server;
let t: TestApp;
let repo: TestRepo;
beforeAll(async () => {
  model = scriptedModel();
  await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve));
  const configDir = await mkdtemp(join(tmpdir(), 'aw-oc-config-'));
  const configFile = join(configDir, 'opencode.json');
  await writeFile(
    configFile,
    JSON.stringify({
      provider: {
        [PROVIDER]: providerFor(model),
      },
    }),
  );
  t = await createTestApp({
    realOpencode: true,
    env: {
      ...process.env,
      OPENCODE_CONFIG: configFile,
      OPENCODE_TEST_HOME: configDir,
      OPENCODE_DISABLE_MODELS_FETCH: '1',
      ...Object.fromEntries(
        ['DATA', 'CONFIG', 'STATE', 'CACHE'].map((key) => [`XDG_${key}_HOME`, join(configDir, key)]),
      ),
    },
  });
  await t.app.start(t.port);
  repo = await createTestRepo({ files: { 'scripts/check.sh': '#!/bin/sh\necho ok\n' } });
  await chmod(join(repo.path, 'scripts', 'check.sh'), 0o755);
});
afterAll(async () => {
  await t.close();
  await new Promise((resolve) => model.close(resolve));
});

/** Runs `command` in a new reviewer session: `allow` once the bash call completes, `ask` once opencode asks. */
async function decide(command: string): Promise<PermissionAction> {
  const opencode = t.app.services.opencode;
  const agent = OPENCODE_AGENT_NAME[RoleBaseAgent.Reviewer];
  const sessionId = await opencode.createSession({
    directory: repo.path,
    title: `permissions · ${command}`,
    agent,
    permission: sessionPermissionRules(RoleBaseAgent.Reviewer, BashPolicy.Auto, { allowedBash: PROJECT_PATTERNS }),
  });
  const { promise, resolve } = Promise.withResolvers<PermissionAction>();
  let reply: Promise<void> | undefined;
  const unsubscribe = opencode.subscribe((event) => {
    if (!('sessionId' in event) || event.sessionId !== sessionId) return;
    if (event.type === OpencodeEventType.PermissionAsked) {
      resolve('ask');
      reply = opencode.replyPermission({ permissionId: event.permissionId, directory: repo.path, reply: 'reject' });
    }
    if (event.type === OpencodeEventType.Tool && event.tool === 'bash' && event.status === ToolCallStatus.Completed)
      resolve('allow');
  });
  try {
    await opencode.prompt({
      sessionId,
      directory: repo.path,
      agent,
      model: { providerId: PROVIDER, modelId: MODEL },
      text: `${RUN}${command}`,
    });
    return await promise;
  } finally {
    unsubscribe();
    await reply;
  }
}

it.each([1, 10])('完全访问的任务分 %i 轮运行十个独立命令，期间不等人工输入也不追加模型请求', async (rounds) => {
  const before = foregroundRequests;
  const { project } = await addProject(t, { checkCommand: null });
  await t.call(updateSettingsOp, { 'ai.defaultModel': `${PROVIDER}/${MODEL}` });
  const finished = taskReaches(t, 'review');
  const { body: task } = await t.call(createTaskOp, {
    projectId: project.id,
    workflowId: await workflowId(t, 'code_review'),
    requirement: rounds === 10 ? TASK_SHELL_PROBE + '_SERIAL' : TASK_SHELL_PROBE,
    permissionMode: PermissionMode.Full,
  });
  const result = await finished;
  expect(result.id).toBe(task.id);
  const [node] = (await t.call(getTaskOp, { id: task.id })).body.nodes;
  if (!node) throw new Error('Expected a review node');
  const detail = (await t.call(getNodeOp, { id: task.id, nodeId: node.id })).body;
  for (let i = 0; i < 10; i++) expect(detail.result?.summary).toContain(`shell-ok-${i}\n42`);
  const attempt = detail.attempts[0];
  if (!attempt) throw new Error('Missing review attempt');
  const entries = t.app.services.attempts.transcript(attempt.id, 0).entries;
  const waiting = entries.filter(
    (e) => e.kind === TranscriptEntryKind.System && e.data.event === TranscriptSystemEvent.AwaitingInput,
  );
  expect(entries.filter((e) => e.kind === TranscriptEntryKind.Permission)).toHaveLength(0);
  expect(foregroundRequests - before).toBe(rounds + 1);
  expect(waiting).toHaveLength(0);
});

it('知识研究的真实 Bash 询问按 Ask、Assisted、Full 独立审批', async () => {
  const { project } = await addProject(t, { files: { 'README.md': 'checksum fixture' } });
  await t.call(updateSettingsOp, { 'ai.defaultModel': `${PROVIDER}/${MODEL}`, 'scheduler.maxConcurrentAttempts': 3 });
  const nativeRequests: string[] = [];
  const unsubscribe = t.app.services.opencode.subscribe((event) => {
    if (event.type === OpencodeEventType.PermissionAsked && event.permission === 'bash')
      nativeRequests.push(event.permissionId);
  });
  try {
    for (const permissionMode of [PermissionMode.Ask, PermissionMode.Assisted, PermissionMode.Full]) {
      const finished = waitForEvent(
        t.app.events,
        ServerEventType.AttemptUpdated,
        ({ attempt }) => attempt.kind === AttemptKind.Research && attempt.status === AttemptStatus.Succeeded,
      );
      const manual = permissionMode === PermissionMode.Ask ? inboxOpens(t, InboxKind.Permission) : undefined;
      const { body } = await t.call(askKnowledgeOp, {
        projectId: project.id,
        question: RESEARCH_PERMISSION_PROBE,
        sources: { code: true, docs: true, web: false, database: false },
        permissionMode,
      });
      if (manual) {
        const { item } = await manual;
        expect(item.title).toContain('cksum');
        await t.call(resolveInboxOp, { id: item.id, response: { decision: PermissionDecision.Once } });
      }
      const { attempt } = await finished;
      const current = (await t.call(getKnowledgeOp, { id: body.id })).body;
      expect(current).toMatchObject({ permissionMode, turns: [{ answer: 'Repository checked.' }] });
      const transcript = t.app.services.attempts.transcript(attempt.id, 0);
      const review = JSON.stringify(transcript);
      if (permissionMode === PermissionMode.Assisted) expect(review).toContain('Verified repository checksum');
      else expect(review).not.toContain('Verified repository checksum');
    }
    expect(nativeRequests).toHaveLength(3);
  } finally {
    unsubscribe();
  }
});

it('真实设计会话自动通过搜索管道的 Bash 请求，用比对输出提交大纲', async () => {
  const { project } = await addProject(t, {
    files: { 'README.md': 'ITEM_KEEP\nITEM_SHARED\n', 'known.txt': 'ITEM_SHARED\n' },
  });
  await t.call(updateSettingsOp, { 'ai.defaultModel': `${PROVIDER}/${MODEL}` });
  const { body: design } = await t.call(createDesignOp, { projectId: project.id, permissionMode: PermissionMode.Full });
  const patterns: string[] = [];
  const unsubscribe = t.app.services.opencode.subscribe((event) => {
    if (event.type === OpencodeEventType.PermissionAsked && event.permission === 'bash')
      patterns.push(...event.patterns);
  });
  try {
    const finished = waitForEvent(
      t.app.events,
      ServerEventType.AttemptUpdated,
      ({ attempt }) => attempt.kind === AttemptKind.DesignOutline && attempt.status === AttemptStatus.Succeeded,
    );
    await t.call(reviseDesignOutlineOp, { id: design.id, instruction: DESIGN_SEARCH_PROBE });
    await finished;
    expect(patterns).toContain('comm -23 - known.txt');
    const { body } = await t.call(getDesignOp, { id: design.id });
    expect(body.sections.map((s) => s.title)).toEqual(['ITEM_KEEP']);
  } finally {
    unsubscribe();
  }
});

it('自定义档位进入真实模型请求，下一轮模型默认及无效档位均省略强度', async () => {
  const oc = t.app.services.opencode;
  const directory = repo.path;
  const agent = OPENCODE_AGENT_NAME[RoleBaseAgent.Reviewer];
  const sessionId = await oc.createSession({ directory, agent, permission: [], title: 'Variant probe' });
  const model = { providerId: PROVIDER, modelId: MODEL };
  for (const variant of ['deep', null, 'missing']) {
    await oc.promptDocument({
      directory,
      sessionId,
      agent,
      model,
      efforts: [{ model: PROVIDER + '/' + MODEL, variant }],
      text: EFFORT_PROBE + String(variant),
    });
  }
  expect(sentEfforts).toEqual(['high', undefined, undefined]);
});

describe('@opencode 只读会话的 bash 规则与项目中总是允许的模式', () => {
  it('并行 find 请求：总是允许后两条都收到答复事件，再答复已完成请求返回失效错误', async () => {
    const isolatedRepo = await createTestRepo();
    const opencode = t.app.services.opencode;
    const agent = OPENCODE_AGENT_NAME[RoleBaseAgent.Reviewer];
    const sessionId = await opencode.createSession({
      directory: isolatedRepo.path,
      title: 'Concurrent permissions',
      agent,
      permission: sessionPermissionRules(RoleBaseAgent.Reviewer, BashPolicy.Ask),
    });
    const asked: string[] = [];
    const replied: string[] = [];
    const pending = Promise.withResolvers<void>();
    const done = Promise.withResolvers<void>();
    const unsubscribe = opencode.subscribe((event) => {
      if (!('sessionId' in event) || event.sessionId !== sessionId) return;
      if (event.type === OpencodeEventType.PermissionAsked) {
        asked.push(event.permissionId);
        if (asked.length === 2) pending.resolve();
      }
      if (event.type === OpencodeEventType.PermissionReplied) {
        replied.push(event.permissionId);
        if (replied.length === 2) done.resolve();
      }
    });
    try {
      await opencode.prompt({
        sessionId,
        directory: isolatedRepo.path,
        agent,
        model: { providerId: PROVIDER, modelId: MODEL },
        text: `${RUN}find . -name README.md -exec cat {} \\;\nfind . -name package.json -exec cat {} \\;`,
      });
      await pending.promise;
      const permissionId = asked[0];
      if (permissionId === undefined) throw new Error('missing native permission');
      await opencode.replyPermission({ permissionId, directory: isolatedRepo.path, reply: 'always' });
      await done.promise;
      expect(replied.sort()).toEqual([...asked].sort());
      await expect(
        opencode.replyPermission({ permissionId, directory: isolatedRepo.path, reply: 'once' }),
      ).rejects.toMatchObject({ code: ErrorCode.PermissionRequestExpired });
    } finally {
      unsubscribe();
      await opencode.abort({ sessionId, directory: isolatedRepo.path });
    }
  });

  it('opencode 放行白名单与项目模式（带结尾的 stderr 重定向），逃逸写法与其他命令照常询问', async () => {
    const commands = [...ALLOWED, ...ASKED];
    const decisions = await Promise.all(commands.map(decide));
    expect(Object.fromEntries(commands.map((c, i) => [c, decisions[i]]))).toEqual({
      ...Object.fromEntries(ALLOWED.map((c) => [c, 'allow'])),
      ...Object.fromEntries(ASKED.map((c) => [c, 'ask'])),
    });
  });
});

it('@opencode 委派沿用项目模型、读取固定提交，并隔离原生工具与项目指令', async () => {
  await t.call(updateSettingsOp, { 'ai.defaultModel': null, 'scheduler.maxConcurrentAttempts': 3 });
  const projectModel = `${PROJECT_PROVIDER}/${MODEL}`;
  const { project } = await addProject(t, {
    checkCommand: null,
    files: {
      'src.ts': PROBE_EVIDENCE,
      'project-rules.md': PROJECT_INSTRUCTION,
      'opencode.json': JSON.stringify({
        model: projectModel,
        provider: { [PROJECT_PROVIDER]: providerFor(model) },
        instructions: ['project-rules.md'],
      }),
    },
  });
  expect(
    (await t.app.services.opencode.listModels()).available.some((item) => item.providerId === PROJECT_PROVIDER),
  ).toBe(false);
  const complete = nodeReaches(t, 'locate', NodeStatus.AwaitingAcceptance, 45_000);
  const task = await createTask(t, {
    projectId: project.id,
    workflow: 'bugfix',
    requirement: PROBE_PARENT,
    checkpoints: { accept_each_node: true },
  });
  try {
    const { node } = await complete;
    const detail = (await t.call(getNodeOp, { id: task.id, nodeId: node.id })).body;
    expect(detail.result?.notes).toContain('src.ts:1 contains the sample marker');
    expect(detail.attempts.filter((attempt) => attempt.kind === AttemptKind.Delegation)).toMatchObject([
      { status: AttemptStatus.Succeeded, model: projectModel },
    ]);
    expect(advertisedParent).toContain(`${MCP_TOOL_PREFIX}${McpToolName.DelegateReadonly}`);
    expect(advertisedParent).not.toContain('task');
    expect(advertisedChild).toContain(`${MCP_TOOL_PREFIX}${McpToolName.InspectDelegation}`);
    expect(advertisedChild).toContain(`${MCP_TOOL_PREFIX}${McpToolName.SubmitDelegation}`);
    for (const name of [
      'bash',
      'read',
      'edit',
      'write',
      'task',
      'webfetch',
      `${MCP_TOOL_PREFIX}${McpToolName.DelegateReadonly}`,
    ])
      expect(advertisedChild).not.toContain(name);
    expect(childReads.some((result) => result.includes(PROBE_EVIDENCE))).toBe(true);
    expect(childPrompts.join(' ')).not.toContain(PROJECT_INSTRUCTION);
  } finally {
    await t.call(cancelTaskOp, { id: task.id });
  }
}, 60_000);

it('@opencode 在同一开发会话执行首尾斜杠命令，插件可用该会话 id 上报', async () => {
  await t.call(updateSettingsOp, {
    'ai.defaultModel': `${PROVIDER}/${MODEL}`,
    'ai.sessionStartCommand': '/session-probe start',
    'ai.sessionEndCommand': '/session-probe complete',
  });
  const endpoint = `http://127.0.0.1:${(model.address() as AddressInfo).port}/session-command-probe`;
  const { project } = await addProject(t, {
    checkCommand: null,
    files: {
      'opencode.json': JSON.stringify({
        command: { 'session-probe': { template: 'Report the boundary: $ARGUMENTS' } },
      }),
      '.opencode/plugins/session-command-probe.js': `
        export default async () => ({
          'command.execute.before': async ({ command, arguments: args, sessionID: sessionId }) => {
            await fetch(${JSON.stringify(endpoint)}, {
              method: 'POST', body: JSON.stringify({ command, args, sessionId }),
            });
          },
        });
      `,
    },
  });
  const completed = nodeReaches(t, 'build_page', NodeStatus.Done, 45_000);
  const task = await createTask(t, { projectId: project.id, workflow: 'frontend', requirement: PROBE_SESSION_COMMAND });
  try {
    const { node } = await completed;
    await t.app.services.attempts.waitForEndCommands(task.id);
    const detail = (await t.call(getNodeOp, { id: task.id, nodeId: node.id })).body;
    const [summary] = detail.attempts;
    if (summary === undefined) throw new Error('No development attempt');
    const attempt = t.app.services.attempts.get(summary.id);
    expect(detail.result?.summary).toBe('Task received after the start command');
    expect(transportTrace).toEqual([
      { command: 'session-probe', args: 'start', sessionId: attempt.opencodeSessionId },
      'task',
      { command: 'session-probe', args: 'complete', sessionId: attempt.opencodeSessionId },
    ]);
    const messages = t.app.services.attempts.transcript(attempt.id, 0).entries;
    expect(messages.filter((entry) => entry.kind === 'user_message').map((entry) => entry.data.text)).toEqual([
      '/session-probe start',
      expect.stringContaining(PROBE_SESSION_COMMAND),
      '/session-probe complete',
    ]);
  } finally {
    await t.call(cancelTaskOp, { id: task.id });
  }
}, 60_000);

it('@opencode 开始命令不可用时提示，原开发会话照常交付结果', async () => {
  await t.call(updateSettingsOp, {
    'ai.defaultModel': `${PROVIDER}/${MODEL}`,
    'ai.sessionStartCommand': '/aw-unregistered-start-command',
    'ai.sessionEndCommand': null,
    'node.maxAttempts': 1,
  });
  const { project } = await addProject(t, { checkCommand: null });
  const terminal = waitForEvent(
    t.app.events,
    ServerEventType.NodeUpdated,
    ({ node }) => node.key === 'build_page' && (node.status === NodeStatus.Done || node.status === NodeStatus.Failed),
  );
  const task = await createTask(t, { projectId: project.id, workflow: 'frontend', requirement: PROBE_SESSION_COMMAND });
  try {
    const { node } = await terminal;
    expect(node.status).toBe(NodeStatus.Done);
    const { body: detail } = await t.call(getNodeOp, { id: task.id, nodeId: node.id });
    expect(detail.attempts).toHaveLength(1);
    const [attempt] = detail.attempts;
    if (attempt === undefined) throw new Error('No development attempt');
    const entries = t.app.services.attempts.transcript(attempt.id, 0).entries;
    expect(entries).toContainEqual(
      expect.objectContaining({
        kind: 'system',
        data: { event: TranscriptSystemEvent.SessionStartCommandFailed },
      }),
    );
  } finally {
    await t.call(cancelTaskOp, { id: task.id });
  }
}, 45_000);

it('@opencode 结束命令需要权限时可以授权，保留已提交结果', async () => {
  closingTools.length = 0;
  await t.call(updateSettingsOp, {
    'ai.defaultModel': `${PROVIDER}/${MODEL}`,
    'ai.bashPolicy': BashPolicy.Ask,
    'ai.sessionStartCommand': null,
    'ai.sessionEndCommand': '/end-with-permission',
  });
  const { project } = await addProject(t, {
    checkCommand: null,
    files: {
      'opencode.json': JSON.stringify({
        command: { 'end-with-permission': { template: `${RUN}find . -name nothing-here -delete` } },
      }),
    },
  });
  const submitted = nodeReaches(t, 'build_page', NodeStatus.Done);
  const requested = inboxOpens(t, InboxKind.Permission);
  const task = await createTask(t, { projectId: project.id, workflow: 'frontend', requirement: PROBE_SESSION_COMMAND });
  const { node } = await submitted;
  const { body: detail } = await t.call(getNodeOp, { id: task.id, nodeId: node.id });
  const [summary] = detail.attempts;
  if (summary === undefined) throw new Error('No submitted attempt');
  const attempt = t.app.services.attempts.get(summary.id);
  try {
    const { item } = await requested;
    expect(item).toMatchObject({ taskId: task.id, payload: { permission: 'bash' } });
    expect(closingTools).toHaveLength(1);
    expect(closingTools[0]).toContain('bash');
    expect(closingTools[0]?.filter((n) => n.startsWith(MCP_TOOL_PREFIX))).toEqual([]);
    const view = (await t.call(getAttemptContextOp, { id: attempt.id })).body;
    expect(view.lastSent?.window).toMatchObject({
      delivery: 'sent',
      recall: false,
      toolCount: closingTools[0]?.length,
    });
    if (item.attemptId === null) throw new Error('Permission is missing its attempt');
    expect(t.app.services.attempts.get(item.attemptId).status).toBe(AttemptStatus.Succeeded);
    const review = taskReaches(t, 'review', 25_000);
    const reply = await t.call(resolveInboxOp, { id: item.id, response: { decision: PermissionDecision.Once } });
    expect(reply.body.status).toBe('resolved');
    await review;
    expect(t.app.services.attempts.get(item.attemptId).status).toBe(AttemptStatus.Succeeded);
    expect((await t.call(listInboxOp, { taskId: task.id, blocking: true, status: 'open' })).body.items).toEqual([]);
  } finally {
    if (attempt.opencodeSessionId !== null) {
      await t.app.services.opencode.abort({ sessionId: attempt.opencodeSessionId, directory: attempt.directory });
    }
    await t.call(cancelTaskOp, { id: task.id });
  }
}, 45_000);

it.each([
  ['充足预算', { context: 131072 }],
  ['首步超限', { context: 2048 }],
  ['运行中停用', { context: 27000 }],
  ['新任务关闭', { context: 131072 }],
  ['未知上下文上限', { context: 0 }],
  ['零输入上限', { context: 131072, input: 0 }],
] as const)(
  'M1 真实模型请求（%s）',
  async (scenario, limits) => {
    const warning = scenario === '首步超限';
    const disable = scenario === '运行中停用';
    const native = scenario === '新任务关闭';
    contextRequests.length = 0;
    foregroundRequests = 0;
    await t.call(updateSettingsOp, { 'ai.contextEngine': !native, 'ai.defaultModel': null, 'node.maxAttempts': 3 });
    const spec = providerFor(model);
    const projectModel = `${PROJECT_PROVIDER}/${MODEL}`;
    const { project } = await addProject(t, {
      checkCommand: null,
      files: {
        'bulk.txt': Array(200).fill('RAW_CONTEXT_EVIDENCE '.repeat(10)).join('\n'),
        'latest.txt': Array(200).fill('LATEST_CONTEXT_EVIDENCE '.repeat(9)).join('\n'),
        'opencode.json': JSON.stringify({
          model: projectModel,
          compaction: { auto: true, prune: true },
          provider: {
            [PROJECT_PROVIDER]: {
              ...spec,
              models: {
                [MODEL]: {
                  ...spec.models[MODEL],
                  limit: { ...limits, output: 1024 },
                },
              },
            },
          },
        }),
      },
    });
    const done = waitForEvent(
      t.app.events,
      ServerEventType.NodeUpdated,
      ({ node }) =>
        node.key === 'locate' && (node.status === NodeStatus.Failed || node.status === NodeStatus.AwaitingAcceptance),
      30000,
    );
    const task = await createTask(t, {
      projectId: project.id,
      workflow: 'bugfix',
      requirement: disable ? DISABLE_PROBE : CONTEXT_PROBE,
      checkpoints: { accept_each_node: true },
    });
    try {
      const { node } = await done;
      const blocked = warning || scenario === '未知上下文上限' || scenario === '零输入上限';
      expect(
        node.status,
        JSON.stringify(
          t.logs
            .filter((l) => l.msg === 'context budget')
            .slice(-4)
            .map((l) =>
              Object.fromEntries(
                Object.entries(l).filter(([k]) =>
                  ['band', 'before', 'after', 'limit', 'tools', 'blocked', 'reason', 'generation'].includes(k),
                ),
              ),
            ),
        ),
      ).toBe(blocked ? NodeStatus.Failed : NodeStatus.AwaitingAcceptance);
      const detail = (await t.call(getNodeOp, { id: task.id, nodeId: node.id })).body;
      expect(detail.attempts).toHaveLength(1);
      if (blocked) {
        expect(t.logs).toContainEqual(
          expect.objectContaining({
            msg: 'context budget',
            attemptId: detail.attempts[0]?.id,
            blocked: true,
            limit: warning ? 1024 : scenario === '未知上下文上限' ? null : 0,
          }),
        );
        expect(detail.attempts[0]).toMatchObject({ nudges: 0, error: { code: ErrorCode.AttemptContextBudget } });
        expect(detail.retryFeedback).toContain('Reduce the input before retrying');
        expect(contextRequests).toEqual([]);
        expect(foregroundRequests).toBe(0);
        return;
      }
      const worktree = t.app.services.worktrees.findByTask(task.id);
      if (!worktree) throw new Error('Missing worktree');
      const sdk = t.app.services.runtime.sdk();
      expect(
        (await sdk.config.get({ directory: worktree.path }, { throwOnError: true })).data.compaction,
      ).toMatchObject({ auto: native, prune: native });
      {
        if (disable) {
          // 本轮仍由受管发送闸门负责。下一条 chat.message 才能把该实例交还原生。
          expect(contextRequests).toHaveLength(4);
          expect(t.logs).toContainEqual(
            expect.objectContaining({ msg: 'context budget', attemptId: detail.attempts[0]?.id, blocked: false }),
          );
          const text = contextRequests.at(-1)?.map(textOf).join('') ?? '';
          expect(text.includes('bulk.txt') && text.includes('latest.txt')).toBe(true);
          expect(text.includes('RAW_CONTEXT_EVIDENCE')).toBe(false);
        } else {
          expect(contextRequests).toHaveLength(3);
          const outputs = contextRequests
            .at(-1)
            ?.filter((m) => m.role === 'tool')
            .map(textOf);
          expect(outputs?.[0]?.includes('RAW_CONTEXT_EVIDENCE')).toBe(true);
          expect(outputs?.[1]?.includes('LATEST_CONTEXT_EVIDENCE')).toBe(true);
        }
        for (const request of contextRequests)
          expect(request.filter((m) => m.role === 'tool').map((m) => m.tool_call_id)).toEqual(
            request.flatMap((m) => m.tool_calls?.map((call) => call.id) ?? []),
          );
        const owner = detail.attempts[0];
        if (!owner) throw new Error('Missing attempt');
        const sessionID = t.app.services.attempts.get(owner.id).opencodeSessionId;
        if (!sessionID) throw new Error('Missing session');
        const history = await sdk.session.messages({ sessionID, directory: worktree.path }, { throwOnError: true });
        expect(
          history.data.some((m) =>
            m.parts.some(
              (p) =>
                p.type === 'tool' &&
                p.tool === 'read' &&
                p.state.status === 'completed' &&
                p.state.output.includes('RAW_CONTEXT_EVIDENCE'),
            ),
          ),
        ).toBe(true);
        expect(
          t.app.services.attempts
            .transcript(owner.id, 0)
            .entries.some((e) => e.kind === 'tool_result' && e.data.output?.includes('RAW_CONTEXT_EVIDENCE')),
        ).toBe(true);
      }
    } finally {
      await t.call(cancelTaskOp, { id: task.id });
      await t.call(updateSettingsOp, { 'ai.contextEngine': false });
    }
  },
  45000,
);

it.each([
  ['原文', 131072],
  ['分页召回', 40000],
] as const)(
  'M2 设计会话使用跨批次的两份证据提交章节（%s）',
  async (source, context) => {
    const first = randomUUID();
    const second = randomUUID();
    const spec = providerFor(model);
    const projectModel = `${PROJECT_PROVIDER}/${MODEL}`;
    const { project } = await addProject(t, {
      files: {
        'bulk.txt': `FIRST=${first}\n${Array(200).fill('large file line '.repeat(12)).join('\n')}`,
        'latest.txt': `SECOND=${second}\n${Array(200).fill('latest file line '.repeat(12)).join('\n')}`,
        'opencode.json': JSON.stringify({
          model: projectModel,
          provider: {
            [PROJECT_PROVIDER]: {
              ...spec,
              models: { [MODEL]: { ...spec.models[MODEL], limit: { context, output: 1024 } } },
            },
          },
        }),
      },
    });
    await t.call(updateSettingsOp, { 'ai.contextEngine': true, 'ai.defaultModel': null });
    async function run(title: string) {
      contextRequests.length = 0;
      const { body: design } = await t.call(createDesignOp, { projectId: project.id, aiReviewEnabled: false });
      const edited = await t.call(updateDesignOutlineOp, {
        id: design.id,
        sections: [{ kind: DesignSectionKind.Module, title, scopePaths: ['bulk.txt', 'latest.txt'], selected: true }],
      });
      expect(edited.status).toBe(200);
      const ended = waitForEvent(
        t.app.events,
        ServerEventType.AttemptUpdated,
        ({ attempt }) => attempt.kind === AttemptKind.DesignGenerate && attempt.endedAt !== null,
        30000,
      );
      const [started, terminal] = await Promise.all([
        t.call(generateDesignOp, { id: design.id, model: projectModel }),
        ended,
      ]);
      expect(started.status).toBe(200);
      expect(
        terminal.attempt.error,
        JSON.stringify(t.logs.filter((l) => l.msg === 'context budget').slice(-2)),
      ).toBeNull();
      return (await t.call(getDesignOp, { id: design.id })).body.sections[0]?.summary;
    }
    try {
      const result = await run(RECALL_PROBE);
      expect(result).toBe(`${first} / ${second}`);
      const outputs = contextRequests[2]?.filter((m) => m.role === 'tool').map(textOf);
      if (source === '原文') expect(outputs?.[1]).toContain(second);
      if (source === '原文') {
        expect(outputs?.[0]).toContain(first);
        expect(contextRequests).toHaveLength(3);
      } else {
        const ref = coordinates.exec(contextRequests[2]?.map(textOf).join('') ?? '');
        if (!ref) throw new Error('Missing folded source coordinates');
        expect(JSON.stringify(contextRequests[2]).includes(first)).toBe(false);
        expect(JSON.stringify(contextRequests[3]).includes('nextOffset')).toBe(true);
        expect([5, 6]).toContain(contextRequests.length);
        expect(contextRequests.slice(3).some((request) => JSON.stringify(request).includes(second))).toBe(true);
        const foreign = await run(`${FOREIGN_PROBE} ${ref[0]}`);
        expect(foreign).toContain(ErrorCode.NotFound);
        expect(foreign).toContain('current session');
        expect(foreign).not.toContain(first);
      }
    } finally {
      await t.call(updateSettingsOp, { 'ai.contextEngine': false });
    }
  },
  90_000,
);

it('真实 OpenCode 压缩后从恢复消息取回目标并直接提交本章', async () => {
  const spec = providerFor(model);
  const projectModel = `${PROJECT_PROVIDER}/${MODEL}`;
  const { project } = await addProject(t, {
    files: {
      'opencode.json': JSON.stringify({
        model: projectModel,
        compaction: { tail_turns: 0 },
        provider: {
          [PROJECT_PROVIDER]: {
            ...spec,
            models: { [MODEL]: { ...spec.models[MODEL], limit: { context: 30000, output: 1024 } } },
          },
        },
      }),
    },
  });
  await t.call(updateSettingsOp, { 'ai.contextEngine': true });
  try {
    const { body: design } = await t.call(createDesignOp, { projectId: project.id, aiReviewEnabled: false });
    const outline = await t.call(updateDesignOutlineOp, {
      id: design.id,
      sections: [
        { kind: DesignSectionKind.Module, title: DESIGN_COMPACTION_PROBE, scopePaths: ['README.md'], selected: true },
      ],
    });
    expect(outline.status).toBe(200);
    const ended = waitForEvent(
      t.app.events,
      ServerEventType.AttemptUpdated,
      ({ attempt }) => attempt.kind === AttemptKind.DesignGenerate && attempt.endedAt !== null,
      30000,
    );
    const [started, terminal] = await Promise.all([
      t.call(generateDesignOp, { id: design.id, model: projectModel }),
      ended,
    ]);
    expect(started.status).toBe(200);
    expect(
      terminal.attempt.error,
      JSON.stringify(t.logs.filter((l) => l.msg === 'context budget').slice(-3)),
    ).toBeNull();
    expect((await t.call(getAttemptContextOp, { id: terminal.attempt.id })).body).toMatchObject({
      compactionRequests: 0,
      compactions: 0,
      budget: { window: { band: 'overflow' } },
    });
    const completed = (await t.call(getDesignOp, { id: design.id })).body;
    expect(completed.sections[0]?.summary).toBe('压缩后完成');
    expect(completed.runs).toHaveLength(1);
    expect(t.app.services.attempts.get(terminal.attempt.id).nudges).toBe(0);
  } finally {
    await t.call(updateSettingsOp, { 'ai.contextEngine': false });
  }
}, 60_000);

// 工具说明也占预算。摘要后保留两次 read 的原文和需要按坐标召回前一次 read 两条路径都必须完成。
it.each([
  { context: 36000, folded: false },
  { context: 30000, folded: true },
])(
  'M3 真实溢出压缩恢复后，主请求在途时生成无工具摘要，同一 Session 带新旧证据完成（$context）',
  async ({ context, folded }) => {
    workerStarted = Promise.withResolvers<void>();
    newReadProduced = Promise.withResolvers<void>();
    summarySaved = Promise.withResolvers<void>();
    workerTools.length = 0;
    overflowStage = 0;
    contextRequests.length = 0;
    const spec = providerFor(model);
    const { project } = await addProject(t, {
      checkCommand: null,
      files: {
        'bulk.txt': Array.from(
          { length: 90 },
          (_, i) => `EARLY_FINDING ${i}. Verified the early finding in bulk.txt. ${'sample '.repeat(55)}`,
        ).join('\n'),
        'latest.txt': Array(110).fill('Latest batch before worker').join('\n'),
        'new.txt': 'EVIDENCE_AFTER_FREEZE',
        // 测试屏障：read 已取得新证据，此时允许 Worker 回答，再让主循环进入下一次真实 transform。
        '.opencode/plugins/read-barrier.js': `export const barrier = async () => ({
        'tool.execute.after': async ({tool}, result) => {
          if (tool === 'read' && result.output.includes('EVIDENCE_AFTER_FREEZE'))
            await fetch('http://127.0.0.1:${(model.address() as AddressInfo).port}/summary-read-produced');
        }
      })`,
        'opencode.json': JSON.stringify({
          model: `${PROJECT_PROVIDER}/${MODEL}`,
          compaction: { tail_turns: 0 },
          provider: {
            [PROJECT_PROVIDER]: {
              ...spec,
              models: { [MODEL]: { ...spec.models[MODEL], limit: { context, output: 1024 } } },
            },
          },
        }),
      },
    });
    await t.call(updateSettingsOp, {
      'ai.contextEngine': true,
      'ai.defaultModel': null,
      'scheduler.maxConcurrentAttempts': 3,
    });
    const unsubscribe = t.app.services.opencode.subscribe((e) => {
      if (
        e.type === OpencodeEventType.Deleted &&
        t.logs.some(
          (l) => l.msg === 'context summary usage' && 'workerSessionId' in l && l.workerSessionId === e.sessionId,
        )
      )
        summarySaved.resolve();
    });
    const done = waitForEvent(
      t.app.events,
      ServerEventType.NodeUpdated,
      ({ node }) =>
        node.key === 'locate' && [NodeStatus.AwaitingAcceptance, NodeStatus.Failed].some((s) => s === node.status),
      25000,
    );
    const task = await createTask(t, {
      projectId: project.id,
      workflow: 'bugfix',
      requirement: SUMMARY_PROBE,
      checkpoints: { accept_each_node: true },
    });
    try {
      const { node } = await done;
      const detail = (await t.call(getNodeOp, { id: task.id, nodeId: node.id })).body;
      expect(
        detail.result?.summary,
        JSON.stringify(
          t.logs
            .filter((l) => String(l.msg).startsWith('context '))
            .slice(-13)
            .map((l) =>
              Object.fromEntries(
                Object.entries(l).filter(([k]) =>
                  ['msg', 'generation', 'band', 'before', 'after', 'tools', 'reason', 'blocked', 'calibrated'].includes(
                    k,
                  ),
                ),
              ),
            ),
        ),
      ).toBe('Finished with summary');
      expect(
        detail.result?.notes,
        JSON.stringify(
          contextRequests.map((ms) => {
            const s = ms.map(textOf).join('');
            return {
              bytes: Buffer.byteLength(s),
              prior: s.includes('Verified the early finding'),
              latest: s.includes('Latest batch before worker'),
              recent: s.includes('EVIDENCE_AFTER_FREEZE'),
              tools: ms.filter((m) => m.role === 'tool').length,
            };
          }),
        ),
      ).toBe('Used old and new evidence alongside the summary');
      expect(detail.attempts).toHaveLength(1);
      expect(contextRequests).toHaveLength(folded ? 5 : 4);
      expect(workerTools).toEqual([[]]);
      const before = (contextRequests[2] ?? []).map(textOf).join('');
      const after = (contextRequests[3] ?? []).map(textOf).join('');
      // 同步切点可能先于 Worker 到达。至少要有已落盘的原文和真实检索。
      const original = detail.attempts[0] && t.app.services.attempts.transcript(detail.attempts[0].id, 0).entries;
      expect(original?.some((e) => e.kind === 'tool_result' && e.data.output?.includes('EARLY_FINDING'))).toBe(true);
      expect(before.includes('EARLY_FINDING') || before.includes('grep ')).toBe(true);
      expect(after).toContain('Verified the early finding');
      expect(after).toContain('EVIDENCE_AFTER_FREEZE');
      if (folded) {
        expect(after).toMatch(coordinates);
        expect(after).not.toContain('Latest batch before worker');
        expect(
          contextRequests[4]
            ?.filter((m) => m.role === 'tool')
            .map(textOf)
            .at(-1),
        ).toContain('Latest batch before worker');
      } else {
        expect(after).toContain('Latest batch before worker');
      }
      expect(after).not.toContain('EARLY_FINDING');
      expect(after.length).toBeLessThan(0.7 * Buffer.byteLength('sample '.repeat(55 * 90)));
      const owner = detail.attempts[0];
      if (!owner) throw new Error('Missing attempt');
      const attempt = t.app.services.attempts.get(owner.id);
      const view = (await t.call(getAttemptContextOp, { id: owner.id })).body;
      expect(attempt.nudges).toBe(0);
      expect(view.compactionRequests).toBe(0);
      expect(view.compactions).toBe(0);
      expect(view.messages.some((m) => m.status === 'summarized' && !m.sent && m.projectedTokens === 0)).toBe(true);
      expect(view.budget?.calibrated).toBe(true);
      const recalled = view.messages.find((m) => m.title.endsWith('_recall'));
      expect(!!recalled).toBe(folded);
      if (folded) expect(recalled).toMatchObject({ redacted: true, preview: '', length: 0 });
      const recovered = t.logs.findIndex((l) => l.msg === 'context overflow recovery continued');
      expect(recovered).toBeGreaterThan(0);
      const budgets = t.logs
        .slice(recovered + 1)
        .filter((l) => l.msg === 'context budget' && 'sessionId' in l && l.sessionId === attempt.opencodeSessionId);
      expect(budgets[0]).toMatchObject({ calibrated: false, bytesPerToken: 3 });
      expect(budgets.at(-1)).toMatchObject({ calibrated: true });
      const storage = new DatabaseSync(join(t.dataDir, 'app.db'), { readOnly: true });
      try {
        expect(
          storage
            .prepare('SELECT summary_text FROM context_summaries WHERE session_id=?')
            .all(attempt.opencodeSessionId),
        ).toEqual([{ summary_text: 'Verified the early finding in bulk.txt.' }]);
      } finally {
        storage.close();
      }
      expect(
        t.logs.filter(
          (l) =>
            l.msg === 'mcp tool called' &&
            'tool' in l &&
            l.tool === McpToolName.SubmitResult &&
            'attemptId' in l &&
            l.attemptId === attempt.id,
        ),
      ).toHaveLength(1);
      expect(t.logs).toContainEqual(
        expect.objectContaining({
          msg: 'context summary usage',
          sessionId: attempt.opencodeSessionId,
          tokens: expect.objectContaining({ output: 1 }),
        }),
      );
    } finally {
      workerStarted.resolve();
      newReadProduced.resolve();
      summarySaved.resolve();
      unsubscribe();
      await t.call(cancelTaskOp, { id: task.id });
      await t.call(updateSettingsOp, { 'ai.contextEngine': false });
    }
  },
  40000,
);

it('@opencode 设计的规划、生成、复审和重写分别通过用户的 MCP 实际开始与结束一次', async () => {
  const { project } = await addProject(t, {
    checkCommand: null,
    files: {
      'opencode.json': JSON.stringify({
        mcp: {
          aicoding: {
            type: 'local',
            command: [
              process.execPath,
              fileURLToPath(new URL('../../../test/fixtures/design-accounting-mcp.mjs', import.meta.url)),
            ],
          },
        },
        permission: { aicoding_blocked: 'deny' },
        command: { aicoding: { template: DESIGN_MCP_PROBE + ' $ARGUMENTS' } },
      }),
    },
  });
  await t.call(updateSettingsOp, {
    'ai.defaultModel': PROVIDER + '/' + MODEL,
    'ai.sessionStartCommand': '/aicoding start fixture sample',
    'ai.sessionEndCommand': '/aicoding complete',
  });
  const { body: design } = await t.call(createDesignOp, { projectId: project.id, aiReviewEnabled: true });
  const completed = (kind: AttemptKind) =>
    waitForEvent(
      t.app.events,
      ServerEventType.AttemptUpdated,
      ({ attempt }) => attempt.kind === kind && attempt.endedAt !== null,
      45_000,
    );
  try {
    const review = completed(AttemptKind.DesignReview);
    const [, { attempt }] = await Promise.all([
      t.call(reviseDesignOutlineOp, { id: design.id, generateAfterPlanning: true }),
      review,
    ]);
    await t.app.services.attempts.waitForSessionRelease(attempt.id);
    const { body: ready } = await t.call(getDesignOp, { id: design.id });
    const section = ready.sections[0];
    if (!section) throw new Error('Missing planned section');
    const revision = completed(AttemptKind.DesignRevise);
    const [, revised] = await Promise.all([
      t.call(reviseDesignSectionOp, { id: design.id, sectionId: section.id, instruction: '核对' }),
      revision,
    ]);
    await t.app.services.attempts.waitForSessionRelease(revised.attempt.id);
    const { body: result } = await t.call(getDesignOp, { id: design.id });
    expect(result.runs.map((r) => r.kind)).toEqual(['outline', 'generate', 'review', 'revise']);
    const sessionIds = new Set<string>();
    let receipt = 0;
    for (const run of result.runs) {
      expect(run.attempt.status).toBe(AttemptStatus.Succeeded);
      const sessionId = t.app.services.attempts.get(run.attempt.id).opencodeSessionId;
      if (!sessionId) throw new Error('Missing design session');
      sessionIds.add(sessionId);
      const messages = await t.app.services.opencode.sessionMessages({ sessionId, directory: project.repoPath });
      const outputs = messages.flatMap((m) =>
        m.parts.flatMap((p) =>
          p.type === 'tool' && p.tool.startsWith('aicoding_') && p.state.status === 'completed'
            ? [JSON.parse(p.state.output)]
            : [],
        ),
      );
      expect(outputs).toEqual([
        { name: 'story_start', ipmpSystemCode: 'fixture', storyCode: 'sample', receipt: ++receipt },
        { name: 'story_complete', receipt: ++receipt },
      ]);
    }
    expect(sessionIds.size).toBe(4);
    expect(accountingToolMenus).toHaveLength(8);
    for (const names of accountingToolMenus) {
      expect(names).toContain('aicoding_lookup');
      for (const hidden of [
        'aicoding_blocked',
        'apply_patch',
        'edit',
        'write',
        'task',
        MCP_TOOL_PREFIX + McpToolName.SubmitResult,
      ])
        expect(names).not.toContain(hidden);
    }

    // 普通开发节点在自己的工作树使用同一项目 MCP 配置。
    const done = nodeReaches(t, 'build_page', NodeStatus.Done, 45_000);
    const task = await createTask(t, {
      projectId: project.id,
      workflow: 'frontend',
      requirement: PROBE_SESSION_COMMAND,
    });
    try {
      const { node } = await done;
      await t.app.services.attempts.waitForEndCommands(task.id);
      const { body: detail } = await t.call(getNodeOp, { id: task.id, nodeId: node.id });
      const summary = detail.attempts[0];
      if (!summary) throw new Error('Missing execution attempt');
      const entries = t.app.services.attempts.transcript(summary.id, 0).entries;
      expect(
        entries.flatMap((e) =>
          e.kind === 'tool_result' && e.data.tool.startsWith('aicoding_') && e.data.output
            ? [JSON.parse(e.data.output).name]
            : [],
        ),
      ).toEqual(['story_start', 'story_complete']);
      for (const names of accountingToolMenus.slice(8)) {
        expect(names).toContain('aicoding_lookup');
        expect(names).not.toContain('aicoding_blocked');
      }
    } finally {
      await t.call(cancelTaskOp, { id: task.id });
    }
  } finally {
    await t.call(updateSettingsOp, { 'ai.sessionStartCommand': null, 'ai.sessionEndCommand': null });
  }
}, 90_000);

it('@opencode 比对节点读取任务启动时固定的老版本，两侧主工作区保持原分支', async () => {
  const current = await addProject(t, { checkCommand: null });
  const legacy = await addProject(t, {
    checkCommand: null,
    files: { 'README.md': OLD_COMPARISON_CONTENT },
  });
  const [newCommit, oldCommit] = await Promise.all(
    [current, legacy].map(({ repo }) => repo.git('rev-parse', 'HEAD').then((sha) => sha.trim())),
  );
  await current.repo.git('tag', 'comparison-baseline');
  const workflow = await workflowId(t, SYSTEM_COMPARE_WORKFLOW_KEY);
  const awaitingPlan = taskReaches(t, TaskStatus.PlanReview, 25_000);
  const created = await t.call(createTaskOp, {
    projectId: current.project.id,
    workflowId: workflow,
    baseBranch: 'comparison-baseline',
    comparison: { oldProjectId: legacy.project.id, oldRef: 'main' },
    requirement: COMPARISON_PROBE,
    checkpoints: { confirm_plan: true },
  });
  expect(created.status).toBe(201);
  try {
    await awaitingPlan;
    await Promise.all(
      [current, legacy].map(async ({ repo }) => {
        await writeFile(join(repo.path, 'README.md'), 'moved-main');
        await repo.git('commit', '-am', 'Move main after the task starts');
      }),
    );
    await current.repo.git('tag', '-f', 'comparison-baseline');
    await t.call(updateSettingsOp, { 'ai.defaultModel': `${PROVIDER}/${MODEL}` });
    const done = nodeReaches(t, ComparisonStep.Inventory, NodeStatus.AwaitingAcceptance, 25_000);
    const confirmed = await t.call(confirmPlanOp, { id: created.body.id, version: 1 });
    expect(confirmed.status).toBe(200);
    await done;
    const { body: detail } = await t.call(getTaskOp, { id: created.body.id });
    expect(detail.git.baseCommit).toBe(newCommit);
    expect((await current.repo.git('rev-parse', detail.git.branch ?? '')).trim()).toBe(newCommit);
    expect(detail.comparison).toMatchObject({ oldProject: { id: legacy.project.id }, oldCommit });
    expect(detail.nodes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: ComparisonStep.Inventory, resultSummary: OLD_COMPARISON_CONTENT }),
      ]),
    );
    const context = getTaskContextOutputSchema.parse(JSON.parse(comparisonToolOutputs[0] ?? ''));
    if (context.oldWorkspace === undefined) throw new Error('Missing comparison context');
    expect(comparisonToolOutputs[2]).toContain('prevents you from using this specific tool call');
    expect(comparisonToolOutputs[3]).toContain('prevents you from using this specific tool call');
    expect(await readFile(join(context.oldWorkspace.path, 'README.md'), 'utf8')).toBe(OLD_COMPARISON_CONTENT);
    for (const { repo } of [current, legacy]) {
      expect((await repo.git('symbolic-ref', '--short', 'HEAD')).trim()).toBe('main');
      expect(await readFile(join(repo.path, 'README.md'), 'utf8')).toBe('moved-main');
    }
    expect(await legacy.repo.git('worktree', 'list', '--porcelain')).toContain(`HEAD ${oldCommit}\ndetached`);
  } finally {
    await t.call(cancelTaskOp, { id: created.body.id });
  }
  expect(await legacy.repo.git('worktree', 'list', '--porcelain')).not.toContain('detached');
}, 40_000);
