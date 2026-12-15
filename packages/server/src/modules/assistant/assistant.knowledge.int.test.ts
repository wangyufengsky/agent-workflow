import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  askKnowledgeOp,
  createConversationOp,
  EntityKind,
  ErrorCode,
  getKnowledgeOp,
  KnowledgeTurnStatus,
  knowledgeLink,
  listCollaborationsOp,
  MCP_SESSION_ARG,
  McpToolName,
  OPENCODE_ASSISTANT_AGENT,
  openAssistantSourceOp,
  ServerEventType,
  sendAssistantMessageOp,
  setConversationPermissionModeOp,
  stopKnowledgeOp,
  type TranscriptPage,
} from '@aw/shared';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { callTool, connectMcp } from '../../../test/helpers/mcp.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

// 18 §4a: the assistant asks the knowledge researcher; the answer comes back later as the next message.

const RESEARCHER = { agent: 'aw-researcher' };
const SOURCES = { code: true, docs: true, database: false, web: false };
const REFUND = 'export function refund(amount: number) {\n  return Math.round(amount * 100) / 100;\n}\n';

let t: TestApp;
let mcp: Client;
let conversationId: string;
let session: Record<string, string>;
let projectId: string;

beforeEach(async () => {
  t = await createTestApp();
  mcp = await connectMcp(t.assistantMcpUrl, t.app.assistantMcpToken);
  projectId = (await addProject(t, { files: { 'src/refund.ts': REFUND } })).project.id;
  conversationId = (await t.call(createConversationOp, {})).body.id;
  const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === conversationId && !c.busy);
  await t.call(sendAssistantMessageOp, { id: conversationId, text: '你好', context: { page: 'home', params: {} } });
  await idle;
  const created = t.fake.sessions.find((s) => s.agent === OPENCODE_ASSISTANT_AGENT);
  if (created === undefined) throw new Error('no assistant session');
  session = { [MCP_SESSION_ARG]: created.id };
});
afterEach(async () => {
  await mcp.close();
  await t.close();
});

/** The app's message reaching the assistant session: the conversation gets busy again. */
const relayed = () =>
  waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === conversationId && c.busy);
const lastAssistantPrompt = () => t.fake.prompts.filter((p) => p.sessionId === session[MCP_SESSION_ARG]).at(-1);

async function entityRefs(): Promise<unknown[]> {
  const res = await t.request({ method: 'GET', url: `/assistant/conversations/${conversationId}/transcript` });
  const page: TranscriptPage = JSON.parse(res.body);
  return page.entries.flatMap((e) => (e.kind === 'entity_ref' ? [e.data] : []));
}

describe('应用助手调用知识问答（18 §4a）', () => {
  it('提问不需要确认、立即返回 researching；研究完成后带引用的回答与导航卡片发回助手会话', async () => {
    t.fake.enqueue(
      script()
        .callTool(McpToolName.SearchDesigns, {})
        .callTool('submit_answer', {
          answer: 'Rounded in `refund()` [1].',
          citations: [{ type: 'file', path: 'src/refund.ts', start_line: 2, end_line: 2 }],
        }),
      RESEARCHER,
    );
    const { tools } = await mcp.listTools();
    const ask = tools.find(({ name }) => name === 'knowledge_ask');
    expect(ask?.inputSchema.properties).toBeDefined();
    expect(ask?.inputSchema.properties).not.toHaveProperty('permissionMode');
    expect(tools.map(({ name }) => name).filter((name) => name.startsWith('knowledge_'))).not.toContain(
      'knowledge_setPermissionMode',
    );

    const delivered = relayed();
    const result = await callTool(mcp, 'knowledge_ask', {
      projectId,
      question: 'Where is the refund rounded?',
      ...session,
    });

    expect(result.isError).toBe(false);
    expect(result.body).toMatchObject({ status: 'researching', instruction: expect.stringContaining('end your turn') });
    const knowledgeId = String(result.body.knowledge_conversation_id);
    await delivered;

    const { body: knowledge } = await t.call(getKnowledgeOp, { id: knowledgeId });
    expect(knowledge.sources).toEqual({ ...SOURCES, design: true });
    expect(t.fake.toolCalls.find(({ name }) => name === McpToolName.SearchDesigns)).toMatchObject({
      isError: false,
      result: { items: [], nextPage: null },
    });
    const turnId = knowledge.turns[0]?.id ?? '';
    const text = lastAssistantPrompt()?.text ?? '';
    expect(text).toContain('Rounded in `refund()` [1].');
    expect(text).toContain(`[1] src/refund.ts line 2 — link: ${knowledgeLink(knowledgeId, { turnId, index: 1 })}`);
    expect(text).toContain(knowledgeLink(knowledgeId));
    expect(await entityRefs()).toEqual([
      { kind: EntityKind.KnowledgeConversation, id: knowledgeId, title: 'Where is the refund rounded?' },
    ]);

    const reopened = await t.call(openAssistantSourceOp, {
      source: { kind: 'knowledge', id: knowledgeId, turnId, citation: 1 },
    });
    expect(reopened.body.id).toBe(conversationId);
    expect(knowledge.permissionMode).toBe('ask');
    await t.call(setConversationPermissionModeOp, { id: conversationId, permissionMode: 'full' });
    t.fake.enqueue(script().hang(), RESEARCHER);
    const followUp = await callTool(mcp, 'knowledge_followUp', {
      id: knowledgeId,
      question: 'Read the citation again',
      ...session,
    });
    expect(followUp.body).toMatchObject({ status: 'researching' });
    const updated = (await t.call(getKnowledgeOp, { id: knowledgeId })).body;
    expect(updated.permissionMode).toBe('ask');
    expect(updated.turns).toHaveLength(2);
    const { items } = (await t.call(listCollaborationsOp, { id: conversationId })).body;
    expect(items).toMatchObject([
      {
        kind: EntityKind.KnowledgeConversation,
        id: knowledgeId,
        status: KnowledgeTurnStatus.Researching,
        attemptId: updated.turns.at(-1)?.attempt.id,
      },
    ]);
  });

  it('提问一建好就在助手对话里放导航卡片，不等研究完成', async () => {
    await t.call(setConversationPermissionModeOp, { id: conversationId, permissionMode: 'full' });
    t.fake.enqueue(script().hang(), RESEARCHER);
    const result = await callTool(mcp, 'knowledge_ask', { projectId, question: 'q', sources: SOURCES, ...session });

    const { body: knowledge } = await t.call(getKnowledgeOp, { id: String(result.body.knowledge_conversation_id) });
    expect(knowledge.turns[0]?.status).toBe(KnowledgeTurnStatus.Researching);
    expect(knowledge.permissionMode).toBe('full');
    expect(await entityRefs()).toEqual([{ kind: EntityKind.KnowledgeConversation, id: knowledge.id, title: 'q' }]);
  });

  it('旧问答只有导航卡时仍回到发起研究的助手会话', async () => {
    t.fake.enqueue(script().hang(), { agent: OPENCODE_ASSISTANT_AGENT });
    await t.call(sendAssistantMessageOp, {
      id: conversationId,
      text: '研究退款',
      context: { page: 'home', params: {} },
    });
    t.fake.enqueue(script().hang(), RESEARCHER);
    const asked = await callTool(mcp, 'knowledge_ask', { projectId, question: '旧问答', sources: SOURCES, ...session });
    const { body: c } = await t.call(getKnowledgeOp, { id: String(asked.body.knowledge_conversation_id) });
    const source = { kind: 'knowledge' as const, id: c.id, turnId: c.turns[0]?.id ?? '' };
    const db = new DatabaseSync(join(t.dataDir, 'app.db'));
    try {
      db.prepare('DELETE FROM assistant_sources WHERE conversation_id = ?').run(conversationId);
    } finally {
      db.close();
    }
    expect((await t.call(openAssistantSourceOp, { source })).body.id).toBe(conversationId);
  });

  it('从已有答案交接只读取原文，再次打开不重发，用户明确追问仍可在原问答研究', async () => {
    const research = waitForEvent(t.app.events, ServerEventType.AttemptUpdated, (e) => e.attempt.endedAt !== null);
    t.fake.enqueue(
      script().callTool('submit_answer', {
        answer: 'Rounded [1].',
        citations: [{ type: 'file', path: 'src/refund.ts', start_line: 2, end_line: 2 }],
      }),
      RESEARCHER,
    );
    const question = { projectId, question: '核对舍入', sources: SOURCES };
    const {
      body: { id },
    } = await t.call(askKnowledgeOp, question);
    await research;
    const read = async () => (await t.call(getKnowledgeOp, { id })).body.turns;
    const [turn] = await read();
    if (turn?.status !== KnowledgeTurnStatus.Answered) throw new Error('Missing answer');
    const source = { kind: 'knowledge' as const, id, turnId: turn.id, citation: 1 };
    const target = { agent: OPENCODE_ASSISTANT_AGENT };
    const more = { id, question: '继续核对边界' };
    t.fake.enqueue(script().hang(), RESEARCHER);
    t.fake.enqueue(
      script()
        .callAppTool('knowledge_get', { id })
        .callAppTool('knowledge_followUp', more)
        .callAppTool('knowledge_ask', question)
        .text('已阅读'),
      target,
    );
    const ready = waitForEvent(
      t.app.events,
      ServerEventType.AssistantUpdated,
      (c) => !c.busy && !!c.usage.latest?.endedAt && c.sources?.some((s) => s.source.id === id) === true,
    );
    const handoff = await t.call(openAssistantSourceOp, { source });
    const assistant = await ready;
    expect(assistant.id).toBe(handoff.body.id);
    expect(t.fake.toolCalls.slice(-3)).toMatchObject([
      { name: 'knowledge_get', isError: false },
      { name: 'knowledge_followUp', isError: true, result: { code: ErrorCode.McpToolNotAllowed } },
      { name: 'knowledge_ask', isError: true, result: { code: ErrorCode.McpToolNotAllowed } },
    ]);
    expect(await read()).toHaveLength(1);
    const again = await t.call(openAssistantSourceOp, { source });
    expect(again.body).toMatchObject({ id: assistant.id, busy: false });
    const idle = waitForEvent(
      t.app.events,
      ServerEventType.AssistantUpdated,
      (c) => c.id === assistant.id && !c.busy && c.usage.latest?.source === 'user',
    );
    t.fake.enqueue(script().callAppTool('knowledge_followUp', more), target);
    const sent = await t.call(sendAssistantMessageOp, {
      id: assistant.id,
      text: more.question,
      context: { page: 'home', params: {} },
    });
    expect(sent.status).toBe(200);
    await idle;
    expect(t.fake.toolCalls.at(-1)).toMatchObject({ name: 'knowledge_followUp', isError: false });
    expect(await read()).toHaveLength(2);
  });

  it('并发交接同一研究只开一个助手会话；研究结束只向它补发一次结果', async () => {
    t.fake.enqueue(script().hang(), RESEARCHER);
    const { body: c } = await t.call(askKnowledgeOp, { projectId, question: '必须保留折扣字段', sources: SOURCES });
    const source = { kind: 'knowledge' as const, id: c.id, turnId: c.turns[0]?.id ?? '' };
    const [a, b] = await Promise.all([
      t.call(openAssistantSourceOp, { source }),
      t.call(openAssistantSourceOp, { source }),
    ]);
    expect(a.body.id).toBeTruthy();
    expect(b.body.id).toBe(a.body.id);
    expect(a.body.id).not.toBe(conversationId);
    await vi.waitFor(() =>
      expect(
        t.fake.prompts.filter((p) => p.text.includes('用户点击了「交给助手」') && p.text.includes('必须保留折扣字段')),
      ).toHaveLength(1),
    );
    await t.call(stopKnowledgeOp, { id: c.id });
    const outcome = () => t.fake.prompts.filter((p) => p.text.includes('did not answer') && p.text.includes(c.id));
    await vi.waitFor(() => expect(outcome()).toHaveLength(1));
    expect((await t.call(openAssistantSourceOp, { source })).body.id).toBe(a.body.id);
    expect(outcome()).toHaveLength(1);
  });

  it('研究失败（停下没提交）时把错误码与原因发回助手会话', async () => {
    t.fake.enqueue(script().text('I could not find it.'), RESEARCHER);
    const delivered = relayed();
    const result = await callTool(mcp, 'knowledge_ask', { projectId, question: 'q', sources: SOURCES, ...session });
    expect(result.body).toMatchObject({ status: 'researching' });
    await delivered;

    const text = lastAssistantPrompt()?.text ?? '';
    expect(text).toContain('did not answer');
    expect(text).toContain('Outcome: failed');
    expect(text).toContain(ErrorCode.AttemptNoResult);
    expect(text).toContain(knowledgeLink(String(result.body.knowledge_conversation_id)));
  });
});
