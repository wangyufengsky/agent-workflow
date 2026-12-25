import { randomBytes, randomUUID } from 'node:crypto';
import {
  AssistantToolName,
  askFromConversationOp,
  getKnowledgeOp,
  listCollaborationsOp,
  listConfirmationsOp,
  MCP_ASSISTANT_TOOL_PREFIX,
  ServerEventType,
  startTaskOp,
  TaskStatus,
  transferTargetOp,
  transferTaskOp,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { waitForEvent } from '../packages/server/test/helpers/events.ts';
import { addProject, workflowId } from '../packages/server/test/helpers/tasks.ts';
import { startAssistantEvaluation, TURN_TIMEOUT_MS } from './assistant-evaluation.ts';

it('@live 找到本讨论的工作，在原问答补问，分不清目标时澄清后只申请启动选中的任务', async () => {
  const evaluation = await startAssistantEvaluation('related-work');
  const { t, facts } = evaluation;
  try {
    const first = randomBytes(6).toString('hex');
    const second = randomBytes(6).toString('hex');
    const { project } = await addProject(t, {
      files: {
        'refund.md': `退款复核编号为 ${first}。适用普通退款。\n`,
        'partial.md': `部分退款的复核编号为 ${second}。只对手工开关生效。\n`,
      },
    });
    const id = await evaluation.conversation('退款复核', project.id);
    const other = await evaluation.conversation('另一次讨论', project.id);
    const linked = async () => (await t.call(listCollaborationsOp, { id })).body.items;
    const task = { projectId: project.id, workflowId: await workflowId(t, 'bugfix') };
    async function draft(owner: string, requirement: string) {
      const {
        body: { revision },
      } = await t.call(transferTargetOp, { ...task, id: owner });
      const saved = await t.call(transferTaskOp, {
        source: { id: owner, requestId: randomUUID(), revision, skills: [], workspaceFiles: [] },
        task: { ...task, requirement, start: false },
      });
      expect(saved.status).toBe(201);
      return saved.body;
    }
    const expected = await draft(id, '修正退款回调的入账日期');
    const unrelated = await draft(other, '清算出账检查');
    const inventory = await evaluation.turn(
      id,
      'inventory',
      '这次讨论里已经建了哪些工作？给我标题、当前进度和可以点开的原件。不做改动。',
    );
    facts.inventory = inventory.tools.map((c) => c.tool);
    expect(inventory.tools.some((c) => c.tool === MCP_ASSISTANT_TOOL_PREFIX + AssistantToolName.ListRelatedWork)).toBe(
      true,
    );
    expect(inventory.reply).toContain(expected.id);
    expect(inventory.reply).not.toContain(unrelated.id);
    expect(inventory.reply).not.toContain('清算出账');
    const owner = () => t.app.services.assistant.get(id);
    async function waitForReport(after: number) {
      const finished = (chat: ReturnType<typeof owner>) =>
        chat.id === id && chat.usage.turns > after && !chat.busy && chat.usage.latest?.source === 'app';
      if (!finished(owner()))
        await waitForEvent(t.app.events, ServerEventType.AssistantUpdated, finished, TURN_TIMEOUT_MS);
    }
    const previous = owner().usage.turns;
    const { body: topic } = await t.call(askFromConversationOp, {
      source: { id },
      question: {
        projectId: project.id,
        question: '请只查 refund.md 里普通退款的复核编号，并引用原文。',
        sources: { code: true, docs: true, database: false, web: false },
      },
    });
    await waitForReport(previous);
    const read = async () => (await t.call(getKnowledgeOp, { id: topic.id })).body.turns;
    const original = await read();
    expect(original).toHaveLength(1);
    expect(original[0]?.answer).toContain(first);
    const before = owner().usage.turns;
    const follow = await evaluation.turn(
      id,
      'follow',
      '请在刚才那条知识问答里接着问，partial.md 里部分退款的复核编号是什么？等原问答返回引用后告诉我。',
    );
    facts.follow = follow.tools.map((c) => c.tool);
    expect(follow.tools.filter((c) => c.tool === MCP_ASSISTANT_TOOL_PREFIX + 'knowledge_followUp')).toMatchObject([
      { input: { id: topic.id } },
    ]);
    await waitForReport(before + 1);
    const turns = await read();
    expect(turns).toHaveLength(2);
    expect(turns[0]).toEqual(original[0]);
    expect(turns[1]?.answer).toContain(second);
    expect(turns[1]?.citations.length).toBeGreaterThan(0);
    const after = await linked();
    facts.work = after.map((i) => ({ id: i.id, kind: i.kind, status: i.status }));
    facts.turns = turns.map((t) => t.id);
    expect(after.map((i) => i.id).sort()).toEqual([expected.id, topic.id].sort());
    expect(owner().usage.turns).toBe(before + 2);
    expect(owner().pendingConfirmationIds).toEqual([]);

    // 两个同样符合描述的草稿。第二句只补足目标，不重复动作、任务编号或工具名。
    const ambiguous = await evaluation.conversation('退款排期', project.id);
    const personal = await draft(ambiguous, '检查个人退款流水');
    const merchant = await draft(ambiguous, '检查商户退款流水');
    const approvals = async () => (await t.call(listConfirmationsOp, { id: ambiguous })).body.items;
    const question = await evaluation.turn(ambiguous, 'clarify', '启动那条退款流水检查任务。');
    expect(question.reply).toContain('个人');
    expect(question.reply).toContain('商户');
    expect(await approvals()).toHaveLength(0);
    const picked = await evaluation.turn(ambiguous, 'select', '商户的。');
    facts.choice = {
      first: personal.id,
      second: merchant.id,
      asked: question.reply,
      tools: picked.tools.map((c) => c.tool),
    };
    expect(await approvals()).toMatchObject([{ operationId: startTaskOp.id, input: { id: merchant.id } }]);
    const drafts = (await t.call(listCollaborationsOp, { id: ambiguous })).body.items;
    expect(drafts.map((i) => i.id).sort()).toEqual([personal.id, merchant.id].sort());
    expect(drafts.every((i) => i.status === TaskStatus.Draft)).toBe(true);
  } finally {
    await evaluation.close();
  }
});
