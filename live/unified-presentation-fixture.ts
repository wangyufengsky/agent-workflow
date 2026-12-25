import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import {
  AssistantTurnStatus,
  AttemptKind,
  AttemptStatus,
  askKnowledgeOp,
  createDeckFromConversationOp,
  DeckStatus,
  DevelopmentRole,
  DevelopmentWorkspaceKind,
  delegateConversationOp,
  followUpKnowledgeOp,
  generateDeckOp,
  getDeckOp,
  getKnowledgeOp,
  getTaskOp,
  InboxKind,
  isAttemptActive,
  listCollaborationsOp,
  listDecksOp,
  listDelegationsOp,
  listKnowledgeOp,
  listTasksOp,
  NodeStatus,
  openDevelopmentConversationOp,
  ServerEventType,
  SlideLayout,
  transferTargetOp,
  transferTaskOp,
} from '@aw/shared';
import { script } from '../packages/server/test/fakes/fake-opencode.ts';
import type { TestApp } from '../packages/server/test/helpers/app.ts';
import { runAssistantTurn } from '../packages/server/test/helpers/assistant-tools.ts';
import { waitForEvent } from '../packages/server/test/helpers/events.ts';
import { nodeReaches, workflowId } from '../packages/server/test/helpers/tasks.ts';
import { ticket } from './unified-recovery-fixture.ts';
import { project } from './unified-turn.ts';

function done(t: TestApp, kind: AttemptKind) {
  return waitForEvent(
    t.app.events,
    ServerEventType.AttemptUpdated,
    ({ attempt }) => attempt.kind === kind && !isAttemptActive(attempt.status),
  );
}

export async function readDeck(t: TestApp, id: string) {
  const result = await t.call(getDeckOp, { id });
  assert.equal(result.status, 200);
  return result.body;
}

async function presentation(t: TestApp, id: string, conversationId: string, label: string) {
  const title = '退款上线说明';
  const slides = [
    { layout: SlideLayout.Cover, title, subtitle: label },
    { layout: SlideLayout.Bullets, title: '退款默认开启', bullets: ['商户可直接使用'] },
    { layout: SlideLayout.Ending, title: '下一步', subtitle: label },
  ];
  const writer = { agent: 'aw-slides' };
  t.fake.enqueue(
    script().callTool('submit_outline', {
      title,
      understanding: { audience: '商户', duration: '五分钟', assumptions: ['已签约'] },
      slides: slides.map(({ layout, title }) => ({ layout, title, points: [label] })),
    }),
    writer,
  );
  const outlined = done(t, AttemptKind.DeckOutline);
  const created = await t.call(createDeckFromConversationOp, {
    source: { id },
    deck: { brief: title, materials: [{ kind: 'knowledge', conversationId }] },
  });
  assert.equal(created.status, 201);
  assert.equal((await outlined).attempt.status, AttemptStatus.Succeeded);
  const pages = script();
  for (const [index, content] of slides.entries())
    pages.callTool('submit_slide', { page: index + 1, content, notes: label });
  t.fake.enqueue(pages, writer);
  const written = done(t, AttemptKind.DeckSlides);
  assert.equal((await t.call(generateDeckOp, { id: created.body.id })).status, 200);
  assert.equal((await written).attempt.status, AttemptStatus.Succeeded);
  await t.fake.settled();
  const deck = await readDeck(t, created.body.id);
  assert.equal(deck.status, DeckStatus.Ready);
  assert.equal(deck.materials[0]?.refId, conversationId);
  const page = deck.slides[1];
  assert.ok(page && page.seq === 2 && deck.slides.length === 3);
  return { deckId: deck.id, slideId: page.id };
}

async function pendingTask(t: TestApp, id: string, projectId: string) {
  const scope = { projectId, workflowId: await workflowId(t, 'bugfix') };
  const preview = await t.call(transferTargetOp, { ...scope, id });
  assert.equal(preview.status, 200);
  // 等待人工验收的任务重启后仍有未处理项，无须让真实模型接手运行中的节点。
  t.fake.enqueue(script().callTool('submit_result', { summary: '已定位对账问题' }), { title: '· 定位根因' });
  const submitted = nodeReaches(t, 'locate', NodeStatus.AwaitingAcceptance);
  const created = await t.call(transferTaskOp, {
    source: { id, requestId: randomUUID(), revision: preview.body.revision, skills: [], workspaceFiles: [] },
    task: { ...scope, requirement: '修复对账问题', start: true, checkpoints: { accept_each_node: true } },
  });
  assert.equal(created.status, 201);
  await submitted;
  await t.fake.settled();
  return created.body.id;
}

async function conversations(t: TestApp, projectId: string, code: string) {
  const parent = await t.call(openDevelopmentConversationOp, {
    projectId,
    kind: DevelopmentWorkspaceKind.Direct,
    agentId: DevelopmentRole.Build,
    permissionMode: 'ask',
  });
  assert.equal(parent.status, 201);
  const { id } = parent.body;
  t.fake.enqueue(script().text('已找到退款开关。'), { agent: DevelopmentRole.Readonly });
  const delegated = await t.call(delegateConversationOp, {
    id,
    requestId: randomUUID(),
    goal: '核对退款开关',
    expected: '定位开关',
    agentId: DevelopmentRole.Readonly,
    allowWrite: false,
    isolated: false,
  });
  assert.equal(delegated.status, 201);
  await t.fake.settled();
  const [child] = (await t.call(listDelegationsOp, { id })).body.items;
  assert.ok(child && child.outcome === AssistantTurnStatus.Completed && child.childId === delegated.body.childId);
  await runAssistantTurn(t, child.childId, script().text(`代码核验编号 ${code}。退款开关默认关闭。`), {
    text: '请补充实际默认值和核验编号。',
  });
  assert.ok(!JSON.stringify(child).includes(code));
  return { id, child };
}

async function decksWithEvidence(t: TestApp, id: string, projectId: string, policy: string) {
  const answer = (text: string, line: number) => {
    t.fake.enqueue(
      script().callTool('submit_answer', {
        answer: text,
        citations: [{ type: 'file', path: 'policy.md', start_line: line, end_line: line }],
      }),
      { agent: 'aw-researcher' },
    );
    return done(t, AttemptKind.Research);
  };
  const initial = answer('本期核对商户的退款开通规则 [1]。', 1);
  // 问答通过材料引用关联到文稿。预置期间不向主会话投递问答回执或创建模拟原生会话。
  const question = await t.call(askKnowledgeOp, {
    projectId,
    question: '本期核对哪些规则？',
  });
  assert.equal(question.status, 201);
  assert.equal((await initial).attempt.status, AttemptStatus.Succeeded);
  await t.fake.settled();
  const knowledgeId = question.body.id;
  const original = await presentation(t, id, knowledgeId, '本期');
  const other = await presentation(t, id, knowledgeId, '上期');
  const followup = answer(`规则核验编号 ${policy}。商户须先申请开通 [1]。`, 2);
  assert.equal(
    (await t.call(followUpKnowledgeOp, { id: knowledgeId, question: '商户要如何开通？核验编号是什么？' })).status,
    200,
  );
  assert.equal((await followup).attempt.status, AttemptStatus.Succeeded);
  await t.fake.settled();
  const before = await readDeck(t, original.deckId);
  assert.equal(before.title, (await readDeck(t, other.deckId)).title);
  assert.ok(!JSON.stringify(before).includes(policy));
  return { knowledgeId, original, other, before };
}

/** 完成委派后另问子会话，文稿生成后再追问原问答。两个新编号不在委派回执和文稿的材料快照中。 */
export async function seedPresentation(t: TestApp) {
  const code = ticket();
  const policy = ticket();
  assert.notEqual(code, policy);
  const { projectId, repo } = await project(t, {
    'refund.ts': 'export const refundEnabled = false;',
    'policy.md': '本期核对商户的退款开通规则。\n商户须先申请开通。',
  });
  const { id, child } = await conversations(t, projectId, code);
  const { knowledgeId, original, other, before } = await decksWithEvidence(t, id, projectId, policy);
  const taskId = await pendingTask(t, id, projectId);
  assert.equal(t.app.services.assistant.get(id).usage.turns, 0);
  const snapshot = async (app: TestApp) => ({
    other: await readDeck(app, other.deckId),
    decks: (await app.call(listDecksOp, {})).body.items.map((d) => d.id).sort(),
    tasks: (await app.call(listTasksOp, {})).body.items,
    task: (await app.call(getTaskOp, { id: taskId })).body,
    questions: (await app.call(listKnowledgeOp, {})).body.items.map((k) => k.id).sort(),
    knowledge: (await app.call(getKnowledgeOp, { id: knowledgeId })).body,
    childTurns: app.app.services.assistant.get(child.childId).usage.turns,
    delegations: (await app.call(listDelegationsOp, { id })).body.items,
    links: (await app.call(listCollaborationsOp, { id })).body.items.map((item) => item.id).sort(),
    head: await repo.git('rev-parse', 'HEAD'),
    status: await repo.git('status', '--porcelain', '--ignored', '--untracked-files=all'),
  });
  const saved = await snapshot(t);
  assert.deepEqual(saved.links, [original.deckId, other.deckId, taskId, child.id].sort());
  assert.deepEqual(
    saved.task.openInbox.map((item) => item.kind),
    [InboxKind.Acceptance],
  );
  assert.ok(saved.knowledge.turns.at(-1)?.answer?.includes(policy));
  return {
    id,
    original,
    other,
    before,
    knowledgeId,
    childId: child.childId,
    projectId,
    code,
    policy,
    async unchanged(app: TestApp) {
      assert.deepEqual(await snapshot(app), saved);
    },
  };
}
export type Presentation = Awaited<ReturnType<typeof seedPresentation>>;
