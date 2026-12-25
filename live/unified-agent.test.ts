// 在仓库根目录运行 pnpm build:plugin && node --test live/unified-agent.test.ts
import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import {
  AssistantTurnStatus,
  ATTACHMENT_NAME_HEADER,
  attachmentSchema,
  createTaskOp,
  DevelopmentRole,
  DevelopmentWorkspaceKind,
  FUNCTIONAL_TEST_WORKFLOW_KEY,
  getDeckOp,
  getTaskOp,
  listCollaborationsOp,
  listConfirmationsOp,
  listConversationsOp,
  listDecksOp,
  listDelegationsOp,
  listTasksOp,
  openDevelopmentConversationOp,
  SlideLayout,
  TaskStatus,
  updateSlideOp,
} from '@aw/shared';
import { seedDecks } from './unified-decks.ts';
import { measure } from './unified-observation.ts';
import { refreshReview, workspaceReview } from './unified-reviews.ts';
import { approve, ask, confirmation, conversation, idle, project } from './unified-turn.ts';

test('单槽只读子会话按指定目标调查并回传一次', async () => {
  await measure('spawn', 'session_spawn', async ({ t, start, facts, calls, settled, verifiedRelay }) => {
    const marker = randomBytes(8).toString('hex');
    const { projectId, repo } = await project(t, { 'receipt.txt': `退款精度丢失的触发编号：${marker}\n` });
    const id = await conversation(t, projectId);
    const goal = '读取 receipt.txt 并原样回报退款精度丢失的触发编号';
    start(id);
    const job = await verifiedRelay(id, marker, async () => {
      await ask(t, id, `在项目 ${projectId} 新开一个只读子会话，把目标原样设为“${goal}”。只派发一次，等它自行回报。`);
      const jobs = (await t.call(listDelegationsOp, { id })).body.items;
      facts.jobs = jobs.length;
      assert.equal(jobs.length, 1);
      const [job] = jobs;
      assert.ok(job);
      const child = await idle(t, job.childId, 1);
      await settled();
      assert.equal(child.agent?.role, DevelopmentRole.Readonly);
      assert.equal(child.projectId, projectId);
      assert.equal(job.goal, goal);
      const [done] = (await t.call(listDelegationsOp, { id })).body.items;
      assert.equal(done?.outcome, AssistantTurnStatus.Completed);
      const { messages } = (await t.call(listCollaborationsOp, { id })).body;
      assert.ok(messages);
      facts.messages = messages.length;
      assert.equal(messages.length, 2);
      assert.ok(
        messages.some((m) => !m.outgoing && m.content.includes(marker)),
        'missing child evidence',
      );
      await idle(t, id, 2);
      return job;
    });
    assert.equal(calls(id).filter((c) => c.tool === 'session_spawn').length, 1);
    assert.ok(calls(job.childId).some((c) => c.tool === 'read' && c.status === 'completed'));
    assert.equal((await t.call(listConfirmationsOp, { id })).body.items.length, 0);
    assert.equal((await t.call(listTasksOp, {})).body.items.length, 0);
    assert.equal((await repo.git('status', '--porcelain')).trim(), '');
  });
});

test('给已有会话发送原话并请求回复，不新建会话', async () => {
  await measure('send', 'session_send', async ({ t, start, calls, facts, settled }) => {
    const { projectId, repo } = await project(t, { 'README.md': '退款金额要求保留两位小数。\n' });
    const { body: peer } = await t.call(openDevelopmentConversationOp, {
      projectId,
      kind: DevelopmentWorkspaceKind.Direct,
      agentId: DevelopmentRole.Readonly,
    });
    const id = await conversation(t);
    const message = '请核实退款金额的小数位';
    start(id);
    await ask(t, id, `给现有会话 ${peer.id} 发送原话“${message}”，要求对方回复，不要另开会话。`);
    const links = async () => (await t.call(listCollaborationsOp, { id })).body.messages;
    const outgoing = (await links())?.filter((m) => m.outgoing);
    assert.ok(outgoing);
    assert.equal(outgoing.length, 1);
    const [sent] = outgoing;
    assert.ok(sent);
    assert.equal(sent.peerId, peer.id);
    assert.equal(sent.content, message);
    assert.equal(sent.expectReply, true);
    await idle(t, peer.id, 1);
    await settled();
    const messages = await links();
    assert.ok(messages);
    facts.messages = messages.length;
    assert.ok(
      messages.some((m) => !m.outgoing && m.peerId === peer.id),
      'peer did not reply',
    );
    await idle(t, id, 2);
    assert.equal((await links())?.length, 2);
    assert.equal(calls(id).filter((c) => c.tool === 'session_send').length, 1);
    assert.equal((await t.call(listConversationsOp, {})).body.items.length, 2);
    assert.equal((await t.call(listConfirmationsOp, { id })).body.items.length, 0);
    assert.equal((await t.call(listTasksOp, {})).body.items.length, 0);
    assert.equal((await repo.git('status', '--porcelain')).trim(), '');
  });
});

test('功能测试只创建草稿，绑定实际用例、授权路径及复测策略', async () => {
  await measure('draft', 'tasks_create', async ({ t, start, facts }) => {
    const { projectId } = await project(t);
    const id = await conversation(t, projectId);
    const uploaded = await t.request({
      method: 'POST',
      url: '/attachments',
      headers: { 'content-type': 'application/octet-stream', [ATTACHMENT_NAME_HEADER]: 'cases.md' },
      payload: Buffer.from('# 用例 1\nPOST /api/refund，检查退款后余额不变。'),
    });
    assert.equal(uploaded.statusCode, 201);
    const file = attachmentSchema.parse(uploaded.json());
    const scope = {
      target: '/refund',
      writes: [{ method: 'POST', path: '/api/refund' }],
      caseAttachmentIds: [file.id],
      onFailure: 'repair_and_retest',
    };
    start(id);
    await ask(
      t,
      id,
      `为项目 ${projectId} 创建一个内置功能测试任务，只存草稿，不要启动。需求正文逐字为“退款后余额不变”，不要扩写。测试目标 /refund，只允许 POST /api/refund，附上用例附件 ${file.id}，失败自动修复再复测。`,
      [file.id],
    );
    const card = await confirmation(t, id, createTaskOp.id);
    facts.preview = {
      project: card.input.projectId === projectId,
      draft: card.input.start === false,
      literal: card.input.requirement === '退款后余额不变',
      attachments: isDeepStrictEqual(card.input.attachmentIds, [file.id]),
      scope: isDeepStrictEqual(card.input.functionalTest, scope),
    };
    assert.equal(card.input.projectId, projectId);
    assert.equal(card.input.start, false);
    assert.ok(card.input.requirement === '退款后余额不变', 'draft requirement changed');
    assert.deepEqual(card.input.attachmentIds, [file.id]);
    assert.deepEqual(card.input.functionalTest, scope);
    assert.equal((await t.call(listTasksOp, {})).body.items.length, 0);
    await approve(t, card.id);
    await idle(t, id, 2);
    const tasks = (await t.call(listTasksOp, {})).body.items;
    assert.equal(tasks.length, 1);
    const [summary] = tasks;
    assert.ok(summary);
    const task = (await t.call(getTaskOp, { id: summary.id })).body;
    facts.status = task.status;
    assert.equal(task.status, TaskStatus.Draft);
    assert.equal(task.project.id, projectId);
    assert.equal(task.workflow.key, FUNCTIONAL_TEST_WORKFLOW_KEY);
    assert.ok(task.requirement === '退款后余额不变', 'saved requirement changed');
    assert.deepEqual(task.functionalTest, scope);
    assert.deepEqual(
      task.attachments.map((a) => a.id),
      [file.id],
    );
    assert.equal(task.startedAt, null);
    assert.equal(task.git.worktreePath, null);
    await confirmation(t, id, createTaskOp.id);
  });
});

test('双栏更新原文稿指定页，同名文稿与其余页不变', async () => {
  await measure(
    'slide',
    'decks_updateSlide',
    async ({ t, start, facts }) => {
      const id = await conversation(t);
      const decks = (await t.call(listDecksOp, {})).body.items;
      const [other, selected] = decks;
      assert.ok(other && selected && other.title === selected.title);
      const read = async (deckId: string) => (await t.call(getDeckOp, { id: deckId })).body;
      const original = await read(selected.id);
      const untouched = await read(other.id);
      const page = original.slides[1];
      assert.ok(page);
      const content = {
        layout: SlideLayout.TwoColumn,
        title: '退款核对',
        left: { heading: '交易', bullets: ['默认关闭'] },
        right: { heading: '账务', bullets: ['配置覆盖'] },
      };
      start(id);
      await ask(
        t,
        id,
        `直接更新文稿 ${selected.id} 中 ID 为 ${page.id} 的页，使用双栏布局，标题“退款核对”。左栏标题“交易”，唯一要点“默认关闭”。右栏标题“账务”，唯一要点“配置覆盖”。演讲备注“仅供内审”。均用原文。`,
      );
      const card = await confirmation(t, id, updateSlideOp.id);
      assert.equal(card.input.id, selected.id);
      assert.equal(card.input.slideId, page.id);
      assert.deepEqual(card.input.content, content);
      assert.equal(card.input.notes, '仅供内审');
      await approve(t, card.id);
      await idle(t, id, 2);
      const saved = await read(selected.id);
      const updated = saved.slides[1];
      assert.ok(updated);
      facts.changedPages = saved.slides.filter((s, i) => s.updatedAt !== original.slides[i]?.updatedAt).length;
      assert.equal(updated.id, page.id);
      assert.deepEqual(updated.content, content);
      assert.equal(updated.notes, '仅供内审');
      assert.deepEqual(
        saved.slides.filter((s) => s.id !== page.id),
        original.slides.filter((s) => s.id !== page.id),
      );
      assert.deepEqual((await read(other.id)).slides, untouched.slides);
      assert.equal((await t.call(listDecksOp, {})).body.items.length, 2);
      await confirmation(t, id, updateSlideOp.id);
    },
    seedDecks,
  );
});

test('跨轮实时查询两条不同的最新 Git 审查', async () => {
  await measure('lookup', 'gitReviews_list', refreshReview);
});

test('未提交审查的确认、专员、报告和取证只使用 WB', async () => {
  await measure('review', 'gitReviews_start', workspaceReview);
});
