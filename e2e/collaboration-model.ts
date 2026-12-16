import { createServer, type IncomingMessage } from 'node:http';
import { MCP_ASSISTANT_TOOL_PREFIX, MCP_TOOL_PREFIX, McpToolName } from '@aw/shared';
import { SUMMARY_LABEL } from '@aw/shared/context';
import {
  answer,
  file,
  firstPage,
  followUp,
  initial,
  inquiry,
  outline,
  secondPage,
  subject,
  updated,
} from './collaboration-samples.ts';

export const requirement = '启用退款并运行 node test.cjs';
export const jobs = [
  { goal: '核查退款开关', result: '开关在 refund.cjs 中。' },
  { goal: '确认测试范围', result: '测试范围包括开关的返回值。' },
];
export const prompt =
  '请安排两个只读子智能体分别核查退款开关和确认测试范围。再查知识库，说明退款默认值，做两页退款流程说明 PPT，并创建任务启用退款。';
export const question = '是否也启用部分退款？';
export const decision = '包含部分退款';
export const inspect = '请在浏览器的地区栏填入上海。';
export const reply = '已按要求填写地区。';
export const receipt = (commit: string) => `退款任务已合并到 main，提交 ${commit.slice(0, 12)}。`;

type Message = { role: string; content: unknown; tool_calls?: { function: { name: string } }[] };
type Input = { model: string; stream: boolean; messages: Message[]; tools?: { function: { name: string } }[] };
type Context = { projectId: string; workflowId: string };
type Completion = string | { name: string; args: Record<string, unknown> };
const assistant = (name: string) => MCP_ASSISTANT_TOOL_PREFIX + name;
const submit = (name: string) => MCP_TOOL_PREFIX + name;

async function readInput(req: IncomingMessage): Promise<Input> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

// 本场景从空会话开始。被移出窗口的协作从已完成回执计数，近端只数这次请求中可见的调用。
// 不使用脚本服务器的调用日志推进步骤，丢失回执时测试必须失败。
function earlierCreations(messages: Message[]) {
  const work = messages.find(
    (m) => m.role === 'user' && typeof m.content === 'string' && m.content.startsWith(SUMMARY_LABEL),
  )?.content;
  if (typeof work !== 'string') return 0;
  return work
    .split('\n')
    .filter((line) =>
      /^agent-workflow-app_(?:delegate_work|knowledge_ask|decks_create|tasks_create) .* completed ok messageId=/.test(
        line,
      ),
    ).length;
}

/** 根据真实 OpenCode 发来的用户消息、可用工具和工具返回继续当前轮。 */
function respond({ messages, tools = [] }: Input, { projectId, workflowId }: Context): Completion {
  const available = (name: string) => tools.some((x) => x.function.name === name);
  const user = messages.findLastIndex((m) => m.role === 'user');
  const text = JSON.stringify(messages[user]?.content ?? '');
  // 只有收到这次任务的已交付快照，才向原讨论回送其中的提交号。
  const snapshot = text.replaceAll('\\"', '"').split('Task snapshot:').at(-1);
  if (snapshot?.includes(requirement) && snapshot.includes('"status": "completed"')) {
    const delivery = snapshot.split('"delivery":')[1];
    if (delivery?.includes('"targetBranch": "main"')) {
      const commit = /"commitSha": "([a-f0-9]{40})"/.exec(delivery)?.[1];
      if (commit) return receipt(commit);
    }
  }
  const response = JSON.stringify(messages.at(-1)?.content ?? '');
  const requested = messages.slice(user + 1).flatMap((m) => m.tool_calls?.map((tool) => tool.function.name) ?? []);
  const step = requested.length;
  if (text.includes(submit(McpToolName.SubmitAnswer)) && !step)
    return { name: submit(McpToolName.SubmitAnswer), args: answer(text.includes(followUp)) };
  if (text.includes('## Now: write the outline') && !step)
    return { name: submit(McpToolName.SubmitOutline), args: outline };
  if (text.includes('## Now: make these pages') && step < 2)
    return { name: submit(McpToolName.SubmitSlide), args: step === 0 ? firstPage : secondPage };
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
  if (text.includes(prompt) && available(assistant('delegate_work'))) {
    const dispatched = earlierCreations(messages.slice(0, user)) + step;
    const goal = jobs[dispatched]?.goal;
    if (goal) return { name: assistant('delegate_work'), args: { goal, expected: '检查结论', role: 'readonly' } };
    if (dispatched === 2)
      return {
        name: assistant('knowledge_ask'),
        args: { projectId, question: inquiry, sources: { code: true, docs: true, database: false, web: false } },
      };
    if (dispatched === 3)
      return { name: assistant('decks_create'), args: { projectId, brief: subject, materials: [] } };
    if (dispatched === 4)
      return { name: assistant('tasks_create'), args: { projectId, workflowId, requirement, baseBranch: 'main' } };
    return '已发起两项核查和知识问答，请确认 PPT 和任务。';
  }
  if (!available('edit')) {
    const child = jobs.find(({ goal }) => text.includes(goal));
    if (child) return child.result;
  }
  if (text.includes(inspect) && available(assistant('browser_read'))) {
    if (!step) return { name: assistant('browser_read'), args: {} };
    if (step === 1 && response.includes('地区'))
      return {
        name: assistant('assistant_actBrowser'),
        args: { action: { kind: 'type', ref: 'e1', clear: true, text: '上海' } },
      };
    if (requested.includes(assistant('assistant_actBrowser'))) return reply;
  }
  return '已收到本项协作的结果。';
}

/** 模型在修复步骤读取文件前让用户完成浏览器交接，避免依赖电脑快慢。 */
export function collaborationModel(context: Context) {
  const task = Promise.withResolvers<void>();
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
    const result = respond(input, context);
    if (typeof result !== 'string' && result.name === 'read') {
      fixing.resolve();
      await task.promise;
    }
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
  return { server, calls, fixing: fixing.promise, finish: task.resolve };
}
