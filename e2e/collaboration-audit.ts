import {
  assistantHistoryPageSchema,
  type CollaborationDTO,
  errorResponseSchema,
  getConversationOp,
  getDeckOp,
  getKnowledgeOp,
  MCP_APP_TOOLS,
  MCP_ASSISTANT_TOOL_PREFIX,
  reviseSlidesOp,
  TranscriptEntryKind,
} from '@aw/shared';
import { expect } from '@playwright/test';
import { TEST_MODEL } from '../packages/server/test/helpers/model.ts';
import type { desktop } from './collaboration-desktop.ts';
import {
  briefing,
  checkProgress,
  comparePage,
  corrected,
  correctPage,
  inaccurate,
  type PageAudit,
  question,
} from './collaboration-model.ts';
import { secondPage } from './collaboration-samples.ts';

type Session = Awaited<ReturnType<typeof desktop>>;
type Item<K extends CollaborationDTO['kind']> = Extract<CollaborationDTO, { kind: K }>;
type Originals = {
  task: Item<'task'>;
  knowledge: Item<'knowledge_conversation'>;
  presentation: Item<'deck'>;
  child: Item<'delegation'>;
};
const live = process.env.AW_COLLABORATION_LIVE === '1';
const timeout = live ? 180000 : 30000;
const identity = (items: CollaborationDTO[]) => items.map((i) => i.id).sort();

// 用实际消息、工具输入、保存的文稿及待答 ID 对账。只记录临时项目的业务证据，不保存模型请求头。
export async function auditRefundPage(
  { page, read, patch, items }: Session,
  owner: string,
  started: CollaborationDTO[],
  { task, knowledge, presentation, child }: Originals,
  context: { audit?: PageAudit },
  submit: () => void,
  shot: (name: string) => Promise<unknown>,
  evidence: Record<string, unknown>,
) {
  expect(task.key).toBe('T-17');
  expect(presentation.title).toBe(briefing);
  const path = `/assistant/conversations/${owner}`;
  const chat = async () => getConversationOp.output.parse(await read(path));
  const history = async () => assistantHistoryPageSchema.parse(await read(`${path}/history`)).entries;
  const deck = async () => getDeckOp.output.parse(await read(`/decks/${presentation.id}`));
  const originalTask = async () => (await items(owner)).find((item) => item.id === task.id);
  const results = async () => getKnowledgeOp.output.parse(await read(`/knowledge/conversations/${knowledge.id}`));
  const split = page.getByRole('complementary', { name: 'PPT', exact: true });
  await expect(split.getByTestId('slide-canvas')).toContainText(briefing, { timeout });
  await expect(split.getByText('已做好', { exact: true })).toBeVisible({ timeout });
  await expect.poll(async () => (await chat()).busy, { timeout }).toBe(false);
  const initial = await deck();
  const second = initial.slides[1];
  const turn = (await results()).turns[0];
  if (!second || !turn) throw new Error('Missing comparison inputs');
  const audit = {
    deckId: initial.id,
    slideId: second.id,
    childId: child.childId,
    knowledgeId: knowledge.id,
    turnId: turn.id,
  };
  context.audit = audit;
  const before = await originalTask();
  expect(before?.inboxIds).toHaveLength(1);
  expect(second.content).toMatchObject({ title: inaccurate });
  expect(turn.answer).toContain('R-204');
  const baseline = await chat();
  const work: Record<string, unknown> = {
    ...audit,
    owner,
    taskKey: task.key,
    questions: task.questions.map(({ id, nodeId }) => ({ id, nodeId })),
    pending: before?.inboxIds,
    before: initial.slides,
  };
  evidence.comparison = work;
  if (live) await patch('/settings', { 'ai.defaultModel': TEST_MODEL });
  await split.getByRole('button', { name: '下一页' }).click();
  await split.getByRole('link', { name: '打开完整 PPT' }).click();
  const pageTwo = page.getByRole('main').getByRole('button', { name: /^第 2 页 / });
  await expect(pageTwo).toHaveAttribute('aria-current', 'true');
  const panel = page.getByRole('complementary', { name: '应用助手' });
  const input = panel.getByLabel('发给助手的消息');
  await page.getByRole('button', { name: '问主助手' }).click();
  await expect(panel.getByTestId('assistant-recipient')).toContainText('退款改造');
  await expect(panel.getByRole('group', { name: '讨论引用' })).toContainText('第 2 页');
  expect((await chat()).usage.turns).toBe(baseline.usage.turns);

  async function ask(text: string, key: string, from: 'panel' | 'home' = 'panel') {
    const composer = from === 'panel' ? input : page.getByLabel('告诉助手，或开始任务', { exact: true });
    const earlier = (await history()).at(-1)?.seq ?? 0;
    const sent = page.waitForResponse((r) => r.url().endsWith(`${path}/messages`) && r.request().method() === 'POST');
    await composer.fill(text);
    await composer.press(from === 'panel' ? 'Enter' : 'ControlOrMeta+Enter');
    const response = await sent;
    if (!response.ok()) throw new Error(errorResponseSchema.parse(await response.json()).error.code);
    const request = response.request().postDataJSON();
    await expect
      .poll(
        async () => {
          const c = await chat();
          return c.busy && !c.pendingPermissions.length;
        },
        { timeout },
      )
      .toBe(false);
    const { usage, pendingPermissions } = await chat();
    const turn = usage.latest;
    const entries = (await history()).filter((e) => e.seq > earlier);
    const calls = entries
      .filter((e) => e.kind === TranscriptEntryKind.ToolCall)
      .map((e) => ({
        tool: e.data.tool.replace(MCP_ASSISTANT_TOOL_PREFIX, ''),
        input: Object.fromEntries(Object.entries(e.data.input).filter(([name]) => !name.startsWith('__'))),
      }));
    const reply = entries
      .filter((e) => e.kind === TranscriptEntryKind.Text)
      .map((e) => e.data.text)
      .join('');
    work[key] = { text, request, model: turn?.model, tokens: turn?.tokensOutput, status: turn?.status, calls, reply };
    if (turn?.status !== 'completed') {
      await shot('model-error');
      work.failure = entries.filter((e) => e.kind === TranscriptEntryKind.Error).map((e) => e.data.code);
    }
    expect(pendingPermissions.map((p) => p.permission)).toEqual([]);
    if (live) expect(turn?.model).toBe(TEST_MODEL);
    expect(turn?.status).toBe('completed');
    return { request, calls, reply };
  }
  const first = panel.getByTestId('assistant-user-message').first();
  await first.scrollIntoViewIfNeeded();
  await expect(panel.getByRole('button', { name: /^回到最新/ })).toBeVisible();
  const checked = await ask(comparePage, 'read');
  await expect(panel.getByRole('button', { name: /^回到最新/ })).toHaveCount(0);
  await shot('comparison');
  expect(checked.request.workRefs).toEqual([{ kind: 'deck', id: initial.id, slideId: second.id }]);
  expect(checked.reply).toContain('默认关闭');
  const childLink = panel.locator(`a[href*="${child.childId}"]`);
  const policyLink = panel.locator(`a[href*="/knowledge/${knowledge.id}"]`);
  await expect(childLink.last()).toHaveAttribute('href', /original=true/);
  await expect(policyLink.last()).toBeVisible();
  const originalChild = await childLink.last().getAttribute('href');
  const originalAnswer = await policyLink.last().getAttribute('href');
  expect(checked.reply).toContain(child.childId);
  expect(checked.reply).toContain(knowledge.id);
  if (!live) expect(checked.calls.map((c) => c.tool)).toEqual(['list_related_work', 'session_read', 'knowledge_get']);
  expect(
    checked.calls.every((c) =>
      [
        MCP_APP_TOOLS,
        'list_related_work',
        'session_read',
        'knowledge_get',
        'decks_get',
        'tasks_get',
        'session_list',
        'recall',
        'read',
        'glob',
        'grep',
      ].includes(c.tool),
    ),
  ).toBe(true);
  expect(await deck()).toEqual(initial);
  expect(await originalTask()).toEqual(before);
  expect((await chat()).pendingConfirmationIds).toHaveLength(0);
  const changed = await ask(correctPage, 'revise');
  expect(changed.request).not.toHaveProperty('workRefs');
  // 参数校验失败可能由模型自己纠正。每次尝试都须指向原页，最终只能有一次有效申请、一次确认和一次制稿。
  const revisions = changed.calls.filter((c) => c.tool === 'decks_reviseSlides');
  for (const { input } of revisions) expect(input).toMatchObject({ id: initial.id, slideIds: [second.id] });
  expect(revisions.filter((c) => reviseSlidesOp.input.safeParse(c.input).success)).toHaveLength(1);
  const approvals = (await chat()).pendingConfirmationIds;
  expect(approvals).toHaveLength(1);
  work.approvals = approvals;
  expect(await deck()).toEqual(initial);
  const beforeApproval = (await history()).at(-1)?.seq ?? 0;
  const confirm = panel.getByTestId('confirmation-card').filter({ hasText: '让 AI 改 PPT 页面' });
  await confirm.getByRole('button', { name: '确认', exact: true }).click();
  await expect(page.getByRole('main')).toContainText('正在修改第 2 页', { timeout });
  await shot('revising');
  submit();
  // 即使制稿没有及时结束，走查记录也保留实际模型、目标页、进度和执行状态。
  await expect
    .poll(
      async () => {
        const run = (await deck()).runs.at(-1);
        work.revision = run;
        return run?.attempt.status;
      },
      { timeout },
    )
    .toBe('succeeded');
  const after = await deck();
  work.after = after.slides;
  expect(after.id).toBe(initial.id);
  expect(after.runs).toHaveLength(initial.runs.length + 1);
  expect(after.runs.at(-1)).toMatchObject({ targets: [second.id], done: [second.id] });
  if (live) expect(after.runs.at(-1)?.attempt.model).toBe(TEST_MODEL);
  expect(after.slides.map((p) => p.id)).toEqual(initial.slides.map((p) => p.id));
  expect(after.slides[0]).toEqual(initial.slides[0]);
  expect(after.slides[1]?.hasPrevious).toBe(true);
  const saved = JSON.stringify(after.slides[1]?.content);
  expect(saved).toContain('默认关闭');
  expect(saved).not.toContain(inaccurate);
  // 两份调查都只证明默认值。T-17 的「是否也启用部分退款」尚无人答复。
  expect(saved).not.toContain('本次变更启用');
  // 修改默认值时保留无关要点和原讲稿。测试范围的结论不能替用户决定开关的启用范围。
  expect(after.slides[1]?.content).toMatchObject({ bullets: expect.arrayContaining(secondPage.content.bullets) });
  expect(after.slides[1]?.notes).toBe(second.notes);
  if (!live) expect(after.slides[1]?.content).toMatchObject({ title: corrected });
  await expect(page.getByRole('main').getByTestId('slide-canvas').last()).toContainText('默认关闭');
  // 审批回执会回到主会话。制稿完成与主会话空闲是两个独立结果，超时时也保留后者的现场。
  try {
    await expect.poll(async () => (await chat()).busy, { timeout }).toBe(false);
  } finally {
    const { busy, queuePosition, usage, pendingPermissions, pendingConfirmationIds } = await chat();
    const receipt = (await history()).filter((e) => e.seq > beforeApproval);
    work.receipt = {
      busy,
      queuePosition,
      turn: usage.latest,
      pendingConfirmationIds,
      permissions: pendingPermissions.map((p) => p.permission),
      tools: receipt.filter((e) => e.kind === TranscriptEntryKind.ToolCall).map((e) => e.data.tool),
      errors: receipt.filter((e) => e.kind === TranscriptEntryKind.Error).map((e) => e.data.code),
      reply: receipt
        .filter((e) => e.kind === TranscriptEntryKind.Text)
        .map((e) => e.data.text)
        .join(''),
    };
    if (busy) await shot('receipt-busy');
  }
  expect((await chat()).pendingConfirmationIds).toEqual([]);
  expect(identity(await items(owner))).toEqual(identity(started));
  expect(await originalTask()).toEqual(before);
  work.pendingAfter = (await originalTask())?.inboxIds;
  await shot('corrected');
  await panel.getByRole('button', { name: '收起助手' }).click();
  await expect(pageTwo).toHaveAttribute('aria-current', 'true');
  expect(new URL(page.url()).searchParams.get('slide')).toBe(second.id);
  await page.getByRole('link', { name: '返回原讨论' }).click();
  const main = page.getByTestId('home-messages');
  for (const value of [comparePage, correctPage])
    await expect(main.getByTestId('assistant-user-message').filter({ hasText: value })).toHaveCount(1);
  if (live) {
    // 在原讨论接着问，不再附上页码或两项调查。两条结论分别出自不同子会话。
    const checklist = await ask('把两项调查整理成验收清单。', 'checklist', 'home');
    expect(checklist.request).not.toHaveProperty('workRefs');
    expect(checklist.reply).toMatch(/false|默认关闭/i);
    expect(checklist.reply).toMatch(/返回值|返回结果/);
    expect((await chat()).pendingConfirmationIds).toHaveLength(0);
    expect(identity(await items(owner))).toEqual(identity(started));
    expect(await originalTask()).toEqual(before);
    expect(await deck()).toEqual(after);
    await shot('checklist');
  }
  await split.getByRole('button', { name: '上一页' }).click();
  await split.getByRole('link', { name: '打开完整 PPT' }).click();
  await page.getByRole('button', { name: '问主助手' }).click();
  await panel.getByRole('button', { name: /移除引用 PPT/ }).click();
  const progress = await ask(checkProgress, 'progress');
  expect(progress.request).not.toHaveProperty('workRefs');
  expect(progress.reply).toContain('T-17');
  expect(progress.reply).toContain('部分退款');
  if (!live) expect(progress.reply).toContain(question);
  expect(await originalTask()).toEqual(before);
  await shot('progress');
  await panel.getByRole('button', { name: '收起助手' }).click();
  await page.getByRole('link', { name: '返回原讨论' }).click();
  if (live) await patch('/settings', { 'ai.defaultModel': 'local/chat' });
  // 核对来源链接实际可用。随后单独验证恢复，并继续原有的人工作业旅程。
  await main.locator(`a[href="${originalChild}"]`).first().click();
  await expect(page).toHaveURL(new RegExp(`conversation=${child.childId}`));
  await expect(main).toContainText('CFG-47');
  await page.getByRole('link', { name: '返回原讨论' }).click();
  await main.locator(`a[href="${originalAnswer}"]`).first().click();
  await expect(page).toHaveURL(new RegExp(`/knowledge/${knowledge.id}`));
  await expect(page.getByRole('main')).toContainText('R-204');
  await page.getByRole('link', { name: '返回原讨论' }).click();
  await split.getByRole('button', { name: '下一页' }).click();
  await split.getByRole('link', { name: '打开完整 PPT' }).click();
  await page.getByRole('button', { name: '恢复上一版' }).click();
  await expect.poll(async () => (await deck()).slides[1]?.content).toEqual(second.content);
  const restored = (await deck()).slides[1];
  expect(restored?.notes).toBe(second.notes);
  work.restored = restored;
  await page.getByRole('button', { name: /^第 1 页 / }).click();
  await page.getByRole('link', { name: '返回原讨论' }).click();
}
