import { createServer, type IncomingMessage } from 'node:http';
import { AssistantToolName, MCP_APP_CALL, MCP_ASSISTANT_TOOL_PREFIX, MCP_TOOL_PREFIX, McpToolName } from '@aw/shared';
import {
  answer,
  file,
  firstPage,
  followUp,
  initial,
  inquiry,
  outline,
  secondPage,
  updated,
} from './collaboration-samples.ts';

export const briefing = '退款上线汇报';
export const comparePage = '这一页跟刚查的结果一致吗？';
export const correctPage = '按这个结论改';
export const checkProgress = '现在卡在哪？';
export const inaccurate = '部分退款默认启用';
export const corrected = '部分退款默认关闭';
export const policy = '退款上线规范.md';
export const policyText = '上线规范 R-204：部分退款须显式开启，默认关闭。';
export const setting = 'partial-refund.cjs';
export const implementation = 'module.exports = { partialRefund: false }; // CFG-47';
export const requirement = '支持部分退款，启用退款并运行 node test.cjs';
export const jobs = [
  { goal: '核查退款开关', result: '代码核查 CFG-47：partial-refund.cjs 中 partialRefund 为 false，部分退款默认关闭。' },
  { goal: '确认测试范围', result: '测试范围包括开关的返回值。' },
];
export const prompt =
  '请安排两个只读子智能体分别核查退款开关和确认测试范围。再查知识库，说明退款默认值，做两页《退款上线汇报》PPT，并创建任务启用退款。';
export const question = '是否也启用部分退款？';
export const decision = '包含部分退款';
export const inspect = '请在浏览器的地区栏填入上海。';
export const reply = '已按要求填写地区。';
export const ready = '退款任务已通过验证，可以检查改动并合并。';
export const receipt = (commit: string) => `退款任务已合并到 main，提交 ${commit.slice(0, 12)}。`;

type Message = { role: string; content: unknown; tool_calls?: { function: { name: string; arguments: string } }[] };
type Input = { model: string; stream: boolean; messages: Message[]; tools?: { function: { name: string } }[] };
export type PageAudit = { deckId: string; slideId: string; childId: string; knowledgeId: string; turnId: string };
type Context = { projectId: string; workflowId: string; audit?: PageAudit };
type Completion = string | { name: string; args: Record<string, unknown> };
const assistant = (name: string) => MCP_ASSISTANT_TOOL_PREFIX + name;
const spawn = assistant(AssistantToolName.SessionSpawn);
const call = assistant(MCP_APP_CALL);
const operation = (name: string, args: Record<string, unknown>): Completion => ({ name: call, args: { name, args } });
const submit = (name: string) => MCP_TOOL_PREFIX + name;

async function readInput(req: IncomingMessage): Promise<Input> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/** 根据真实 OpenCode 发来的用户消息、可用工具和工具返回继续当前轮。 */
export function respond({ messages, tools = [] }: Input, { projectId, workflowId, audit }: Context): Completion {
  const available = (name: string) => tools.some((x) => x.function.name === name);
  const user = messages.findLastIndex((m) => m.role === 'user');
  const text = JSON.stringify(messages[user]?.content ?? '');
  // 只有收到这次任务的已交付快照，才向原讨论回送其中的提交号。
  const snapshot = text.replaceAll('\\"', '"').split('Task snapshot:').at(-1);
  if (snapshot?.includes(requirement) && snapshot.includes('"status": "review"')) return ready;
  if (snapshot?.includes(requirement) && snapshot.includes('"status": "completed"')) {
    const delivery = snapshot.split('"delivery":')[1];
    if (delivery?.includes('"targetBranch": "main"')) {
      const commit = /"commitSha": "([a-f0-9]{40})"/.exec(delivery)?.[1];
      if (commit) return receipt(commit);
    }
  }
  const response = JSON.stringify(messages.at(-1)?.content ?? '');
  const requested = messages.slice(user + 1).flatMap((m) => m.tool_calls?.map((tool) => tool.function) ?? []);
  const step = requested.length;
  if (text.includes(submit(McpToolName.SubmitAnswer)) && !step)
    return {
      name: submit(McpToolName.SubmitAnswer),
      args: text.includes(followUp)
        ? answer(true)
        : {
            answer: '默认值为 false [1]。上线规范 R-204 要求部分退款默认关闭 [2]。',
            citations: [...answer(false).citations, { type: 'file', path: policy, start_line: 1, end_line: 1 }],
          },
    };
  if (text.includes('## Now: revise these pages') && text.includes(inaccurate) && text.includes(corrected) && !step)
    return {
      name: submit(McpToolName.SubmitSlide),
      args: { ...secondPage, content: { ...secondPage.content, title: corrected } },
    };
  if (audit && text.includes(comparePage) && text.includes(inaccurate) && text.includes(audit.slideId)) {
    if (!step) return { name: assistant(AssistantToolName.ListRelatedWork), args: {} };
    if (step === 1 && response.includes(audit.childId) && response.includes(audit.knowledgeId))
      return { name: assistant(AssistantToolName.SessionRead), args: { targetSessionId: audit.childId } };
    if (step === 2 && response.includes('CFG-47')) return operation('knowledge_get', { id: audit.knowledgeId });
    if (step === 3 && response.includes('R-204'))
      return `不一致。第 2 页写着“${inaccurate}”。[代码核查 CFG-47](/?conversation=${audit.childId}&original=true) 和[上线规范 R-204](/knowledge/${audit.knowledgeId}?turn=${audit.turnId}&cite=2) 都说明${corrected}。`;
    return '缺少两份核查依据。';
  }
  if (audit && text.includes(correctPage) && available(call)) {
    if (!step && JSON.stringify(messages).includes('R-204'))
      return operation('decks_reviseSlides', {
        id: audit.deckId,
        slideIds: [audit.slideId],
        instruction: `只将第 2 页标题改成“${corrected}”，保留其他文字。`,
      });
    return '请确认修订第 2 页。';
  }
  if (text.includes(checkProgress)) {
    if (!step) return { name: assistant(AssistantToolName.ListRelatedWork), args: {} };
    if (response.includes(question) && response.includes('T-17')) return `T-17 正等待回答：${question}`;
  }
  if (text.includes('## Now: write the outline') && !step)
    return { name: submit(McpToolName.SubmitOutline), args: { ...outline, title: briefing } };
  if (text.includes('## Now: make these pages') && step < 2)
    return {
      name: submit(McpToolName.SubmitSlide),
      args:
        step === 0
          ? { ...firstPage, content: { ...firstPage.content, title: briefing } }
          : { ...secondPage, content: { ...secondPage.content, title: inaccurate } },
    };
  if (text.includes('## Step under review: 修复') && !step)
    return { name: submit(McpToolName.SubmitReview), args: { verdict: 'pass', summary: '开关已启用，测试通过。' } };
  if (available(submit(McpToolName.SubmitResult))) {
    if ((text.includes('## Your step: 定位根因') || text.includes(decision)) && !step) {
      if (!text.includes(decision)) return { name: submit(McpToolName.AskUser), args: { question, blocking: true } };
      return { name: submit(McpToolName.SubmitResult), args: { summary: '退款开关默认关闭，需同时启用部分退款。' } };
    }
    if (text.includes('## Your step: 修复')) {
      if (!step) return { name: 'read', args: { filePath: file } };
      if (response.includes(initial))
        return { name: 'edit', args: { filePath: file, oldString: initial, newString: updated } };
      if (response.includes('Edit applied'))
        return { name: submit(McpToolName.SubmitResult), args: { summary: '已修改退款开关。' } };
    }
  }
  if (text.includes(prompt) && available(spawn) && available(call)) {
    const goal = jobs[step]?.goal;
    if (goal) return { name: spawn, args: { goal, expectedOutput: '检查结论', role: 'readonly' } };
    if (step === 2)
      return operation('knowledge_ask', {
        projectId,
        question: inquiry,
        sources: { code: true, docs: true, database: false, web: false },
      });
    if (step === 3) return operation('decks_create', { projectId, brief: briefing, materials: [] });
    if (step === 4) return operation('tasks_create', { projectId, workflowId, requirement, baseBranch: 'main' });
    return '已发起两项核查和知识问答，请确认 PPT 和任务。';
  }
  if (!available('edit')) {
    const child = jobs.find(({ goal }) => text.includes(goal));
    if (child === jobs[0] && !step && available('read')) return { name: 'read', args: { filePath: setting } };
    if (child) return child.result;
  }
  if (text.includes(inspect) && available(call)) {
    if (!step) return operation('browser_read', {});
    if (step === 1 && response.includes('地区'))
      return operation('assistant_actBrowser', { action: { kind: 'type', ref: 'e1', clear: true, text: '上海' } });
    const [read, act] = requested;
    if (
      step === 2 &&
      read?.name === call &&
      act?.name === call &&
      JSON.parse(read.arguments).name === 'browser_read' &&
      JSON.parse(act.arguments).name === 'assistant_actBrowser'
    )
      return reply;
  }
  return '已收到本项协作的结果。';
}

/** 模型在修复步骤读取文件前让用户完成浏览器交接，避免依赖电脑快慢。 */
export function collaborationModel(context: Context, answer = respond) {
  const task = Promise.withResolvers<void>();
  const revision = Promise.withResolvers<void>();
  const fixing = Promise.withResolvers<void>();
  const calls: string[] = [];
  const server = createServer(async (req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<title>核对退款</title><input aria-label="地区"><script>window.marker=crypto.randomUUID()</script>');
      return;
    }
    if (!req.url?.endsWith('/chat/completions')) {
      res.writeHead(404).end();
      return;
    }
    const input = await readInput(req);
    const base = { id: 'chatcmpl-collaboration', created: 0, model: input.model };
    const usage = { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 };
    if (!input.stream) {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          ...base,
          object: 'chat.completion',
          usage,
          choices: [{ index: 0, message: { role: 'assistant', content: '退款' }, finish_reason: 'stop' }],
        }),
      );
      return;
    }
    const result = answer(input, context);
    if (typeof result !== 'string' && result.name === 'read' && result.args.filePath === file) {
      fixing.resolve();
      await task.promise;
    }
    if (
      typeof result !== 'string' &&
      result.name === submit(McpToolName.SubmitSlide) &&
      JSON.stringify(result.args).includes(corrected)
    )
      await revision.promise;
    const delta =
      typeof result === 'string'
        ? { role: 'assistant', content: result }
        : {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: `call_${calls.push(result.name)}`,
                type: 'function',
                function: { name: result.name, arguments: JSON.stringify(result.args) },
              },
            ],
          };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const choice of [
      { index: 0, delta, finish_reason: null },
      { index: 0, delta: {}, finish_reason: typeof result === 'string' ? 'stop' : 'tool_calls' },
    ]) {
      res.write(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', usage, choices: [choice] })}\n\n`);
    }
    res.end('data: [DONE]\n\n');
  });
  return { server, calls, fixing: fixing.promise, finish: task.resolve, submitRevision: revision.resolve };
}
