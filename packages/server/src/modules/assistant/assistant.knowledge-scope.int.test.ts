import {
  askKnowledgeOp,
  createConversationOp,
  DevelopmentRole,
  DevelopmentWorkspaceKind,
  ErrorCode,
  getKnowledgeOp,
  listConfirmationsOp,
  openDevelopmentConversationOp,
  PermissionMode,
  sendAssistantMessageOp,
  setConversationPermissionModeOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

let t: TestApp;
let projectId: string;
const researcher = { agent: 'aw-researcher' };

beforeEach(async () => {
  t = await createTestApp();
  projectId = (await addProject(t)).project.id;
});
afterEach(() => t.close());

async function runQuestionTool(chatId: string, name: string, args: Record<string, unknown>) {
  const { assistant } = t.app.services;
  t.fake.enqueue(script().callAppTool(name, args), { directory: assistant.runDirectory(chatId) });
  const request = await t.call(sendAssistantMessageOp, {
    id: chatId,
    text: '核对已有知识问答',
    context: { page: 'home', params: {} },
  });
  expect(request.status).toBe(200);
  await t.fake.settled();
  const { sessionId } = assistant.contextSource(chatId);
  const call = t.fake.toolCalls.findLast((entry) => entry.sessionId === sessionId && entry.name === name);
  if (!call) throw new Error('Missing knowledge tool result');
  return { isError: call.isError, body: call.result };
}

async function question(permissionMode: PermissionMode) {
  t.fake.enqueue(
    script().callTool('submit_answer', {
      answer: '说明 [1]',
      citations: [{ type: 'file', path: 'README.md', start_line: 1, end_line: 1 }],
    }),
    researcher,
  );
  const result = await t.call(askKnowledgeOp, { projectId, main: true, permissionMode, question: '核对说明' });
  expect(result.status).toBe(201);
  await t.fake.settled();
  return result.body.id;
}

it.each(['普通会话', 'Build', '其他项目'])('助手追问不能借用原问答的项目或更宽审批权限，%s', async (origin) => {
  const id = await question(origin === '其他项目' ? PermissionMode.Ask : PermissionMode.Full);
  const chat =
    origin === 'Build'
      ? (
          await t.call(openDevelopmentConversationOp, {
            projectId,
            agentId: DevelopmentRole.Build,
            kind: DevelopmentWorkspaceKind.Direct,
          })
        ).body
      : (
          await t.call(
            createConversationOp,
            origin === '其他项目' ? { projectId: (await addProject(t)).project.id } : {},
          )
        ).body;
  await t.call(setConversationPermissionModeOp, { id: chat.id, permissionMode: PermissionMode.Ask });
  expect((await runQuestionTool(chat.id, 'knowledge_get', { id })).body).toMatchObject({ id });
  const command = 'cksum README.md';
  const follow = script();
  if (origin !== '其他项目') follow.requestPermission('bash', [command], { command });
  t.fake.enqueue(follow.callTool('submit_answer', { answer: '继续核实', citations: [] }), researcher);
  const call = await runQuestionTool(chat.id, 'knowledge_followUp', { id, question: '继续核实' });
  await t.fake.settled();
  expect(t.fake.permissionReplies.map((p) => p.reply)).toEqual([]);
  expect(call).toMatchObject({ isError: true, body: { code: ErrorCode.McpToolNotAllowed } });
  expect((await t.call(getKnowledgeOp, { id })).body.turns).toHaveLength(1);
  expect((await t.call(listConfirmationsOp, { id: chat.id })).body.items).toHaveLength(0);
});

it('Build 追问同项目原件沿用原问答目录与更窄授权', async () => {
  const id = await question(PermissionMode.Ask);
  const { body: chat } = await t.call(openDevelopmentConversationOp, {
    projectId,
    agentId: DevelopmentRole.Build,
    kind: DevelopmentWorkspaceKind.Isolated,
  });
  await t.call(setConversationPermissionModeOp, { id: chat.id, permissionMode: PermissionMode.Full });
  t.fake.enqueue(script().callTool('submit_answer', { answer: '已核实', citations: [] }), researcher);
  expect((await runQuestionTool(chat.id, 'knowledge_followUp', { id, question: '继续核实' })).body).toMatchObject({
    status: 'researching',
    knowledge_conversation_id: id,
  });
  await t.fake.settled();
  const thread = (await t.call(getKnowledgeOp, { id })).body;
  expect(thread.turns).toHaveLength(2);
  expect(thread.workspaceId).toBeUndefined();
  expect(thread.permissionMode).toBe(PermissionMode.Ask);
});

it('恢复研究会话期间主会话撤销完全访问，不向专员提交追问', async () => {
  const id = await question(PermissionMode.Full);
  const { body: chat } = await t.call(createConversationOp, { projectId, permissionMode: PermissionMode.Full });
  const original = t.fake.prompts[0]?.sessionId;
  if (!original) throw new Error('Missing researcher session');
  const rules = t.fake.sessionRules.bind(t.fake);
  let changed = false;
  vi.spyOn(t.fake, 'sessionRules').mockImplementation(async (params) => {
    const result = await rules(params);
    if (params.sessionId === original && !changed) {
      const narrower = await t.call(setConversationPermissionModeOp, {
        id: chat.id,
        permissionMode: PermissionMode.Ask,
      });
      changed = narrower.status === 200;
    }
    return result;
  });
  t.fake.enqueue(script().callTool('submit_answer', { answer: '补答', citations: [] }), researcher);
  await runQuestionTool(chat.id, 'knowledge_followUp', { id, question: '请继续核对' });
  expect(changed).toBe(true);
  const thread = (await t.call(getKnowledgeOp, { id })).body;
  expect(thread.turns.at(-1)?.attempt).toMatchObject({
    status: 'failed',
    error: { code: ErrorCode.McpToolNotAllowed },
  });
  expect(t.fake.prompts.filter((p) => p.sessionId === original)).toHaveLength(1);
});
