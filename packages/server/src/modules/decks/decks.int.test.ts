import { existsSync, realpathSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  ARTIFACT_WORKFLOW_KEY,
  AssistantPage,
  askKnowledgeOp,
  confirmAssistantCallOp,
  createConversationOp,
  createDeckOp,
  type DeckDTO,
  DeckRunKind,
  DeckStatus,
  deleteDeckOp,
  deleteProjectOp,
  ErrorCode,
  generateDeckOp,
  getDeckOp,
  getTaskOp,
  listDecksOp,
  McpToolName,
  readonlyBashRules,
  releaseDevelopmentWorkspaceOp,
  restoreSlideOp,
  reviseOutlineOp,
  reviseSlidesOp,
  reviseTaskArtifactOp,
  ServerEventType,
  SlideLayout,
  sendAssistantMessageOp,
  stopDeckOp,
  TaskStatus,
  updateDeckOp,
  updateOutlineOp,
  updateSlideOp,
} from '@aw/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { expectAttemptPermissions } from '../../../test/helpers/attempt-permissions.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { isolatedWorkspace } from '../../../test/helpers/specialist-workspace.ts';
import { addProject, createTask, taskInReview, taskReaches } from '../../../test/helpers/tasks.ts';

const WRITER = { agent: 'aw-slides' };
const UNDERSTANDING = { audience: '团队同事', duration: '约 10 分钟', assumptions: ['听众了解项目背景'] };
const OUTLINE = {
  title: '问候模块上线',
  understanding: UNDERSTANDING,
  slides: [
    { layout: SlideLayout.Cover, title: '问候模块上线', points: ['做了什么'] },
    { layout: SlideLayout.Bullets, title: '改动三件事', points: ['新增模块', '补了测试'] },
    { layout: SlideLayout.Steps, title: '上线步骤', points: ['评审', '合并'] },
  ],
};
const cover = (title = '问候模块上线') => ({ layout: SlideLayout.Cover, title, subtitle: '本周进展' });
const bullets = (items = ['新增 greet()', '补了单测']) => ({
  layout: SlideLayout.Bullets,
  title: '改动三件事',
  bullets: items,
});
const steps = { layout: SlideLayout.Steps, title: '上线步骤', steps: [{ label: '评审' }, { label: '合并' }] };

let t: TestApp;
beforeEach(async () => {
  t = await createTestApp();
});
afterEach(() => t.close());

const ENDED = ['succeeded', 'failed', 'aborted', 'interrupted'];
/** Subscribe before the action: the next PPT work to end. */
const workEnds = () =>
  waitForEvent(
    t.app.events,
    ServerEventType.AttemptUpdated,
    (d) => d.attempt.kind.startsWith('deck_') && ENDED.includes(d.attempt.status),
  );

const get = async (id: string): Promise<DeckDTO> => (await t.call(getDeckOp, { id })).body;

/** Runs an operation that starts AI work and waits until the work and its scripted turns are over. */
async function work(start: () => Promise<{ status: number; body: unknown }>, status = 200): Promise<void> {
  const ended = workEnds();
  const res = await start();
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  await ended;
  await t.fake.settled();
}

const outlineTurn = (outline: Record<string, unknown> = OUTLINE) => script().callTool('submit_outline', outline);

/** A PPT with its outline written (not confirmed). */
async function outlined(input: z.input<typeof createDeckOp.input>) {
  t.fake.enqueue(outlineTurn(), WRITER);
  let id = '';
  await work(async () => {
    const res = await t.call(createDeckOp, input);
    id = res.body.id;
    return res;
  }, 201);
  return get(id);
}

/** A PPT with its three pages made. */
async function made(): Promise<DeckDTO> {
  const deck = await outlined({
    brief: '向团队介绍问候模块\n十分钟',
    materials: [{ kind: 'text', content: '本周新增了问候模块。' }],
  });
  t.fake.enqueue(
    script()
      .callTool('submit_slide', { page: 1, content: cover() })
      .callTool('submit_slide', { page: 2, content: bullets(), notes: '先讲为什么' })
      .callTool('submit_slide', { page: 3, content: steps }),
    WRITER,
  );
  await work(() => t.call(generateDeckOp, { id: deck.id }));
  return get(deck.id);
}

const toolResults = (name: string) => t.fake.toolCalls.filter((c) => c.name === name);

describe('指定版本作为 PPT 资料', () => {
  const drafts = [
    {
      format: 'Word',
      tool: 'write_task_docx',
      file: '复盘.docx',
      contents: (text: string) => ({ blocks: [{ type: 'paragraph', text }] }),
      original: '本期共处理 717 个订单。',
      revised: '本期共处理 818 个订单。',
    },
    {
      format: 'Excel',
      tool: 'write_task_xlsx',
      file: '复盘.xlsx',
      contents: (text: string) => ({
        sheets: [
          { name: '汇总', columns: [{ header: '总额', type: 'number' }], rows: [[5001]] },
          { name: '各渠道', columns: [{ header: '渠道' }], rows: [[text]] },
        ],
      }),
      original: '旧版客户渠道',
      revised: '新版客户渠道',
    },
  ];

  it.each(drafts)('$format 读指定旧版本，并保留任务和版本的来源', async (fixture) => {
    const { project } = await addProject(t);
    const publish = (text: string) =>
      script()
        .callTool(fixture.tool, { file: fixture.file, ...fixture.contents(text) })
        .callTool('submit_result', {
          summary: '已发布文件',
        });
    t.fake.enqueue(publish(fixture.original), { title: '生成首版产物' });
    const first = taskReaches(t, TaskStatus.Review);
    const task = await createTask(t, { projectId: project.id, workflow: ARTIFACT_WORKFLOW_KEY });
    await first;
    const version = (await t.call(getTaskOp, { id: task.id })).body.artifact?.versions.at(-1);
    if (version === undefined) throw new Error('Missing first artifact version');

    t.fake.enqueue(publish(fixture.revised), { title: '产物修改 1' });
    const second = taskReaches(t, TaskStatus.Review);
    await t.call(reviseTaskArtifactOp, {
      id: task.id,
      versionId: version.id,
      notes: [{ anchor: { kind: 'whole' }, quote: '', note: '更新统计内容' }],
    });
    await second;

    if (fixture.format === 'Word') {
      const { body: conversation } = await t.call(createConversationOp, { projectId: project.id });
      const ready = waitForEvent(
        t.app.events,
        ServerEventType.AssistantUpdated,
        (c) => c.id === conversation.id && !c.busy,
      );
      const sent = await t.call(sendAssistantMessageOp, {
        id: conversation.id,
        text: '把我现在看的这版做成 PPT',
        context: { page: AssistantPage.Task, params: { taskId: task.id, artifactVersionId: version.id } },
      });
      expect(sent.status).toBe(200);
      await ready;
      expect(t.fake.prompts.at(-1)?.system).toContain(
        `viewing artifact v1 (${fixture.file}, artifactVersionId ${version.id})`,
      );
    }

    t.fake.enqueue(script().callTool('submit_outline', OUTLINE), WRITER);
    const written = workEnds();
    const created = await t.call(createDeckOp, {
      brief: '把旧版做成汇报',
      materials: [{ kind: 'artifact', taskId: task.id, artifactVersionId: version.id }],
    });
    expect(created.status).toBe(201);
    await written;
    const deck = await get(created.body.id);
    expect(deck.materials).toMatchObject([
      {
        kind: 'artifact',
        title: `${task.key} · ${fixture.file} · v1`,
        refId: task.id,
        artifactVersionId: version.id,
      },
    ]);
    const writer = t.fake.sessions.find((session) => session.agent === 'aw-slides');
    const prompt = t.fake.prompts.find(({ sessionId }) => sessionId === writer?.id)?.text;
    expect(prompt).toContain(fixture.original);
    expect(prompt).not.toContain(fixture.revised);
    expect(prompt).toContain(`${fixture.file} · v1`);
    if (fixture.format === 'Excel') {
      expect(prompt).toContain('5001');
      expect(prompt).toContain('工作表「各渠道」');
    }
  });
});

describe('PPT', () => {
  it('从任务结果出大纲：只读会话、资料快照、页数校验；确认后逐页制作直到完成', async () => {
    const { project, repo } = await addProject(t, { files: { 'src/greet.ts': 'export const greet = () => "hi";\n' } });
    const task = await taskInReview(t, project.id, { 'src/greet.ts': 'export const greet = () => "hello";\n' });

    t.fake.enqueue(
      script()
        .callTool('submit_outline', { ...OUTLINE, slides: OUTLINE.slides.slice(0, 2) })
        .callTool('submit_outline', OUTLINE),
      WRITER,
    );
    let id = '';
    await work(async () => {
      const res = await t.call(createDeckOp, {
        brief: '把这次修复做成 3 页汇报',
        materials: [{ kind: 'task', taskId: task.id }],
        slideCount: 3,
        theme: 'claude_code',
      });
      id = res.body.id;
      return res;
    }, 201);

    const writer = t.fake.sessions.find((s) => s.agent === 'aw-slides');
    expect(writer?.directory).toBe(repo.path);
    expectAttemptPermissions(writer?.permission, readonlyBashRules(), McpToolName.SubmitOutline, [
      McpToolName.SubmitResult,
    ]);
    const first = t.fake.prompts.find((p) => p.sessionId === writer?.id)?.text ?? '';
    expect(first).toContain('把这次修复做成 3 页汇报');
    expect(first).toContain(`# Task ${task.key}`);
    expect(first).toContain('Fixed: Fix the greeting');
    expect(first).toContain('src/greet.ts (+1 −1)');
    expect(first).toContain('exactly 3');
    // Two pages when three were asked for: rejected with the reason, the corrected outline is taken.
    expect(toolResults('submit_outline').map((c) => c.isError)).toEqual([true, false]);
    expect(JSON.stringify(toolResults('submit_outline')[0]?.result)).toContain('exactly 3 pages');

    let deck = await get(id);
    expect(deck).toMatchObject({
      title: '问候模块上线',
      theme: 'claude_code',
      status: DeckStatus.OutlineReady,
      project: { id: project.id },
      understanding: UNDERSTANDING,
      outlineConfirmed: false,
      materials: [{ kind: 'task', refId: task.id, title: `${task.key} · ${task.title}` }],
    });
    expect(deck.slides.map((s) => [s.seq, s.layout, s.title, s.content])).toEqual([
      [1, 'cover', '问候模块上线', null],
      [2, 'bullets', '改动三件事', null],
      [3, 'steps', '上线步骤', null],
    ]);

    // The user edits the outline: retitles page 2, drops page 3, adds a quote page.
    const [p1, p2] = deck.slides;
    deck = (
      await t.call(updateOutlineOp, {
        id,
        slides: [
          { id: p1?.id, layout: SlideLayout.Cover, title: '问候模块上线', points: [] },
          { id: p2?.id, layout: SlideLayout.Bullets, title: '改了两处', points: ['greet 返回 hello'] },
          { layout: SlideLayout.Quote, title: '结论', points: ['可以合并'] },
        ],
      })
    ).body;
    expect(deck.slides.map((s) => [s.seq, s.title])).toEqual([
      [1, '问候模块上线'],
      [2, '改了两处'],
      [3, '结论'],
    ]);
    expect(deck.slides[1]?.id).toBe(p2?.id);

    t.fake.enqueue(
      script()
        .callTool('submit_outline', OUTLINE)
        .callTool('submit_slide', { page: 1, content: cover() })
        // Not the right length, and a page that is not part of the work: both rejected with hints.
        .callTool('submit_slide', { page: 2, content: bullets(['这一条写得太长了'.repeat(10)]) })
        .callTool('submit_slide', { page: 9, content: cover() })
        .callTool('submit_slide', { page: 2, content: bullets(), notes: '讲两句' })
        .callTool('submit_slide', { page: 3, content: { layout: SlideLayout.Quote, quote: '**可以合并**' } }),
      WRITER,
    );
    await work(() => t.call(generateDeckOp, { id }));

    expect(toolResults('submit_outline').at(-1)).toMatchObject({
      isError: true,
      result: { code: ErrorCode.McpToolNotAllowed },
    });
    const slides = toolResults('submit_slide');
    expect(slides.map((c) => c.isError)).toEqual([false, true, true, false, false]);
    expect(JSON.stringify(slides[1]?.result)).toContain('bullets');
    expect(JSON.stringify(slides[2]?.result)).toContain('Page 9 is not one of the pages of this work: 1, 2, 3');
    expect(slides.map((c) => (c.result as { remaining?: number[] }).remaining)).toEqual([
      [2, 3],
      undefined,
      undefined,
      [3],
      [],
    ]);
    // The writer kept its session: the pages were asked for on it, with the edited outline.
    expectAttemptPermissions(
      t.fake.sessions.find((s) => s.id === writer?.id)?.permission,
      readonlyBashRules(),
      McpToolName.SubmitSlide,
      [McpToolName.SubmitResult],
    );
    expect(t.fake.sessions.filter((s) => s.agent === 'aw-slides')).toHaveLength(1);
    expect(t.fake.prompts.at(-1)?.text).toContain('### Page 2 · `bullets` · 改了两处\n- greet 返回 hello');

    deck = await get(id);
    expect(deck.status).toBe(DeckStatus.Ready);
    expect(deck.outlineConfirmed).toBe(true);
    expect(deck.slides.map((s) => [s.layout, s.notes, s.hasPrevious])).toEqual([
      ['cover', '', false],
      ['bullets', '讲两句', false],
      ['quote', '', false],
    ]);
    expect(deck.runs.map((r) => [r.kind, r.attempt.status, r.done.length])).toEqual([
      [DeckRunKind.Outline, 'succeeded', 0],
      [DeckRunKind.Slides, 'succeeded', 3],
    ]);
    // Generating again has nothing left to make.
    expect((await t.call(generateDeckOp, { id })).body).toMatchObject({
      error: { code: ErrorCode.StateTransitionInvalid },
    });

    const { body: list } = await t.call(listDecksOp, { projectId: project.id });
    expect(list.items).toEqual([
      expect.objectContaining({ id, status: DeckStatus.Ready, slideCount: 3, madeCount: 3, cover: cover() }),
    ]);
  });

  it('按意见重写大纲沿用同一会话并带上手改的大纲；确认后不能再改大纲', async () => {
    const deck = await outlined({ brief: '介绍问候模块' });
    const [first, ...rest] = deck.slides;
    await t.call(updateOutlineOp, {
      id: deck.id,
      slides: [{ id: first?.id, layout: SlideLayout.Cover, title: '我改过的封面', points: [] }, ...rest],
    });

    t.fake.enqueue(outlineTurn({ ...OUTLINE, title: '重写后的标题' }), WRITER);
    await work(() => t.call(reviseOutlineOp, { id: deck.id, instruction: '少讲背景' }));

    expect(t.fake.sessions).toHaveLength(1);
    const prompt = t.fake.prompts.at(-1)?.text ?? '';
    expect(prompt).toContain('少讲背景');
    expect(prompt).toContain('我改过的封面');
    expect(prompt).not.toContain('## Brief');
    expect((await get(deck.id)).title).toBe('重写后的标题');

    // A renamed PPT keeps its name when the outline is rewritten.
    await t.call(updateDeckOp, { id: deck.id, title: '我的标题' });
    t.fake.enqueue(outlineTurn(), WRITER);
    await work(() => t.call(reviseOutlineOp, { id: deck.id, instruction: '再短一点' }));
    expect((await get(deck.id)).title).toBe('我的标题');

    t.fake.enqueue(script().hang(), WRITER);
    await t.call(generateDeckOp, { id: deck.id });
    expect((await t.call(reviseOutlineOp, { id: deck.id, instruction: '改' })).body).toMatchObject({
      error: { code: ErrorCode.DeckBusy },
    });
    const stopped = workEnds();
    await t.call(stopDeckOp, { id: deck.id });
    await stopped;
    expect((await t.call(reviseOutlineOp, { id: deck.id, instruction: '改' })).body).toMatchObject({
      error: { code: ErrorCode.StateTransitionInvalid },
    });
  });

  it('只提交改过的标题会保留 AI 的最新要点、讲稿和恢复点，版式失效时不写入', async () => {
    const deck = await made();
    const page = deck.slides[1];
    if (!page) throw new Error('Missing slide');
    const target = { id: deck.id, slideId: page.id };
    const content = bullets(['只在测试环境开放']);
    t.fake.enqueue(script().callTool('submit_slide', { page: 2, content, notes: '暂不对外发布' }), WRITER);
    await work(() => t.call(reviseSlidesOp, { id: deck.id, slideIds: [page.id], instruction: '核对范围' }));

    const title = '退款范围';
    const saved = await t.call(updateSlideOp, { ...target, content: { layout: SlideLayout.Bullets, title } });
    expect(saved.status, saved.raw.body).toBe(200);
    const result = await get(deck.id);
    expect(result.slides[1]).toMatchObject({
      id: page.id,
      content: { ...content, title },
      notes: '暂不对外发布',
      hasPrevious: true,
    });
    expect(result.slides[0]).toEqual(deck.slides[0]);
    expect(result.slides[2]).toEqual(deck.slides[2]);
    expect(
      (await t.call(updateSlideOp, { ...target, content: { layout: SlideLayout.Cover, title } })).body,
    ).toMatchObject({ error: { code: ErrorCode.StateTransitionInvalid } });
    expect((await get(deck.id)).slides).toEqual(result.slides);
    const restored = await t.call(restoreSlideOp, target);
    expect(restored.body.slides[1]).toMatchObject({ content: page.content, notes: page.notes, hasPrevious: false });
  });

  it('允许清空副标题和单独改讲稿，合并后仍按当前版式校验', async () => {
    const deck = await made();
    const page = deck.slides[0];
    if (!page) throw new Error('Missing cover');
    const target = { id: deck.id, slideId: page.id };
    const layout = SlideLayout.Cover;
    expect((await t.call(updateSlideOp, { ...target, content: { layout }, notes: '新讲稿' })).status).toBe(200);
    expect((await get(deck.id)).slides[0]).toMatchObject({ content: page.content, notes: '新讲稿' });
    expect((await t.call(updateSlideOp, { ...target, content: { layout, subtitle: null } })).status).toBe(200);
    const updated = (await get(deck.id)).slides[0];
    expect(updated?.content).toEqual({ layout, title: cover().title });
    expect(updated?.notes).toBe('新讲稿');
    expect((await t.call(updateSlideOp, { ...target, content: { layout, title: '   ' } })).body).toMatchObject({
      error: { code: ErrorCode.ValidationFailed },
    });
    expect((await get(deck.id)).slides[0]).toEqual(updated);
  });

  it('双栏小标题单独更新，表头与行整项修改，写入前核对每行列数', async () => {
    const deck = await made();
    const second = deck.slides[1];
    const third = deck.slides[2];
    if (!second || !third) throw new Error('Missing slide');
    const pair = {
      layout: SlideLayout.TwoColumn,
      title: '渠道对比',
      left: { heading: '线上', bullets: ['按原路返回'] },
      right: { heading: '线下', bullets: ['由门店处理'] },
    };
    const table = {
      layout: SlideLayout.Table,
      title: '退款周期',
      columns: ['渠道', '天数'],
      rows: [['转账', '2 天']],
    };
    t.fake.enqueue(
      script()
        .callTool('submit_slide', { page: 2, content: pair })
        .callTool('submit_slide', { page: 3, content: table }),
      WRITER,
    );
    await work(() => t.call(reviseSlidesOp, { id: deck.id, slideIds: [second.id, third.id], instruction: '补充对比' }));
    const left = { heading: '原渠道' };
    const heading = await t.call(updateSlideOp, {
      id: deck.id,
      slideId: second.id,
      content: { layout: SlideLayout.TwoColumn, left },
    });
    expect(heading.body.slides[1]?.content).toEqual({ ...pair, left: { ...pair.left, ...left } });

    const target = { id: deck.id, slideId: third.id };
    const layout = SlideLayout.Table;
    const columns = ['渠道', '周期', '备注'];
    for (const content of [
      { layout, rows: [['汇款', '3 天']] },
      { layout, columns, rows: table.rows },
    ]) {
      const failed = await t.call(updateSlideOp, { ...target, content });
      expect(failed.body).toMatchObject({ error: { code: ErrorCode.ValidationFailed } });
      expect((await get(deck.id)).slides[2]).toEqual(heading.body.slides[2]);
    }
    const rows = [['汇款', '3 天', '节假日顺延']];
    const saved = await t.call(updateSlideOp, { ...target, content: { layout, columns, rows } });
    expect(saved.body.slides[2]?.content).toEqual({ ...table, columns, rows });
  });

  it('助手需要提交完整内容与讲稿，残缺的整页请求不会进入审批或写库', async () => {
    const deck = await made();
    const slide = deck.slides[1];
    if (!slide) throw new Error('Missing slide');
    const target = { id: deck.id, slideId: slide.id };
    const {
      body: { id },
    } = await t.call(createConversationOp, {});
    const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
    t.fake.enqueue(
      script()
        .callDeferredTool('decks_updateSlide', {
          ...target,
          content: { layout: SlideLayout.Bullets, title: '只有标题' },
          notes: '新讲稿',
        })
        .callDeferredTool('decks_updateSlide', { ...target, content: bullets(['缺少讲稿']) }),
    );
    await t.call(sendAssistantMessageOp, {
      id,
      text: '按结论改第二页',
      context: { page: AssistantPage.PptDeck, params: { deckId: deck.id, slideId: slide.id } },
    });
    expect((await idle).pendingConfirmationIds).toHaveLength(0);
    expect(t.fake.toolCalls.slice(-2).map((call) => call.isError)).toEqual([true, true]);
    expect((await get(deck.id)).slides).toEqual(deck.slides);
  });

  it('助手提交整页内容也能恢复修改前已保存的内容和讲稿', async () => {
    const deck = await made();
    const page = deck.slides[1];
    if (!page) throw new Error('Missing slide');
    const target = { id: deck.id, slideId: page.id };
    await t.call(updateSlideOp, { ...target, content: bullets(['手工校对']), notes: '现场讲稿' });
    const {
      body: { id },
    } = await t.call(createConversationOp, {});
    const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
    t.fake.enqueue(
      script().callDeferredTool('decks_updateSlide', {
        ...target,
        content: bullets(['助手整页修改']),
        notes: '新讲稿',
      }),
    );
    await t.call(sendAssistantMessageOp, {
      id,
      text: '按刚才的结论改第二页',
      context: { page: AssistantPage.PptDeck, params: { deckId: deck.id, slideId: page.id } },
    });
    const { pendingConfirmationIds } = await idle;
    const revision = t.fake.toolCalls.at(-1);
    expect(revision?.isError, JSON.stringify(revision?.result)).toBe(false);
    expect(pendingConfirmationIds).toHaveLength(1);
    const [approval] = pendingConfirmationIds;
    if (!approval) throw new Error('Missing confirmation');
    expect((await get(deck.id)).slides[1]?.notes).toBe('现场讲稿');
    expect((await t.call(confirmAssistantCallOp, { id: approval })).body.result?.ok).toBe(true);
    const revised = await get(deck.id);
    expect(revised.slides[1]).toMatchObject({ content: bullets(['助手整页修改']), notes: '新讲稿', hasPrevious: true });
    expect(revised.slides[0]).toEqual(deck.slides[0]);
    expect(revised.slides[2]).toEqual(deck.slides[2]);
    const restored = (await t.call(restoreSlideOp, target)).body;
    expect(restored.slides[1]).toMatchObject({ content: bullets(['手工校对']), notes: '现场讲稿', hasPrevious: false });
  });

  it('让 AI 改一页保留上一版，可以恢复；手动修改不覆盖上一版', async () => {
    const deck = await made();
    const page2 = deck.slides[1];
    if (page2 === undefined) throw new Error('no page 2');

    t.fake.enqueue(script().callTool('submit_slide', { page: 2, content: bullets(['只留一条']) }), WRITER);
    await work(() => t.call(reviseSlidesOp, { id: deck.id, slideIds: [page2.id], instruction: '精简到一条' }));
    const prompt = t.fake.prompts.at(-1)?.text ?? '';
    expect(prompt).toContain('精简到一条');
    expect(prompt).toContain('新增 greet()');
    expect(prompt).toContain('先讲为什么');

    let revised = await get(deck.id);
    expect(revised.slides[1]).toMatchObject({ content: bullets(['只留一条']), notes: '', hasPrevious: true });

    const edited = { ...bullets(['只留一条，我补一句']), title: '我改的标题' };
    revised = (await t.call(updateSlideOp, { id: deck.id, slideId: page2.id, content: edited, notes: '手写' })).body;
    expect(revised.slides[1]).toMatchObject({ content: edited, notes: '手写', hasPrevious: true });

    revised = (await t.call(restoreSlideOp, { id: deck.id, slideId: page2.id })).body;
    expect(revised.slides[1]).toMatchObject({ content: bullets(), notes: '先讲为什么', hasPrevious: false });
    expect((await t.call(restoreSlideOp, { id: deck.id, slideId: page2.id })).body).toMatchObject({
      error: { code: ErrorCode.StateTransitionInvalid },
    });
  });

  it('停止后显示没做完，继续制作只做剩下的页；制作中不能改内容', async () => {
    const deck = await outlined({ brief: '介绍问候模块' });
    t.fake.enqueue(script().callTool('submit_slide', { page: 1, content: cover() }).hang(), WRITER);
    // The turn keeps working after page 1: wait for that page, not for the turn.
    const firstPage = waitForEvent(
      t.app.events,
      ServerEventType.DeckUpdated,
      (d) => t.app.services.decks.get(d.deckId).slides[0]?.content !== null,
    );
    await t.call(generateDeckOp, { id: deck.id });
    await firstPage;

    const busy = await get(deck.id);
    expect(busy.status).toBe(DeckStatus.Generating);
    expect((await t.call(updateDeckOp, { id: deck.id, theme: 'dracula' })).status).toBe(200);
    const page1 = busy.slides[0];
    if (page1 === undefined) throw new Error('no page 1');
    expect(
      (await t.call(updateSlideOp, { id: deck.id, slideId: page1.id, content: cover('x'), notes: '' })).body,
    ).toMatchObject({
      error: { code: ErrorCode.DeckBusy },
    });
    expect((await t.call(deleteDeckOp, { id: deck.id })).body).toMatchObject({ error: { code: ErrorCode.DeckBusy } });

    const stopped = workEnds();
    await t.call(stopDeckOp, { id: deck.id });
    await stopped;
    let after = await get(deck.id);
    expect(after.status).toBe(DeckStatus.Incomplete);
    expect(after.slides.map((s) => s.content !== null)).toEqual([true, false, false]);

    t.fake.enqueue(
      script()
        .callTool('submit_slide', { page: 2, content: bullets() })
        .callTool('submit_slide', { page: 3, content: steps }),
      WRITER,
    );
    await work(() => t.call(generateDeckOp, { id: deck.id }));
    after = await get(deck.id);
    expect(after.status).toBe(DeckStatus.Ready);
    expect(after.runs.at(-1)?.targets).toEqual(after.slides.slice(1).map((s) => s.id));
    expect(t.fake.prompts.at(-1)?.text).not.toContain('### Page 1');
  });

  it('没有项目时在空白目录中工作；PPT 的会话不能用任务工具', async () => {
    t.fake.enqueue(
      script()
        .callTool('submit_result', { summary: 'x' })
        .ask({ question: '几页？', blocking: true })
        .callTool('submit_outline', OUTLINE),
      WRITER,
    );
    await work(
      () =>
        t.call(createDeckOp, { brief: '把这段文字做成 PPT', materials: [{ kind: 'text', content: '第一行\n第二行' }] }),
      201,
    );

    expect(t.fake.sessions[0]?.directory).toBe(realpathSync(join(t.dataDir, 'ppt', 'blank')));
    expect(t.fake.prompts[0]?.text).toContain(
      '<material index="1" kind="text" title="第一行">\n第一行\n第二行\n</material>',
    );
    expect(toolResults('submit_result')[0]?.isError).toBe(true);
    expect(toolResults('ask_user')[0]?.isError).toBe(true);
    const { body: list } = await t.call(listDecksOp, {});
    expect(list.items[0]).toMatchObject({ project: null, status: DeckStatus.OutlineReady, cover: null });
  });

  it('删除 PPT 清理它的尝试与会话流；删除项目后 PPT 保留', async () => {
    const { project } = await addProject(t);
    const deck = await outlined({ brief: '介绍', projectId: project.id });
    const attemptId = deck.runs[0]?.attempt.id ?? '';
    const transcript = join(t.dataDir, 'runs', 'ppt', `${attemptId}.jsonl`);
    expect(existsSync(transcript)).toBe(true);

    expect((await t.call(deleteProjectOp, { id: project.id })).status).toBe(204);
    expect((await get(deck.id)).project).toBeNull();

    expect((await t.call(deleteDeckOp, { id: deck.id })).status).toBe(204);
    expect((await t.call(getDeckOp, { id: deck.id })).body).toMatchObject({ error: { code: ErrorCode.DeckNotFound } });
    expect(existsSync(transcript)).toBe(false);
  });
});

it('文稿固定初次指定的代码工作区，续写不跟随其他工作区，释放不清空资料或重定向模型', async () => {
  const { project } = await addProject(t);
  const workspace = await isolatedWorkspace(t, project.id);
  const brief = '向同事介绍项目';
  const materials = [{ kind: 'text' as const, content: '当时冻结的资料' }];
  const deck = await outlined({ brief, projectId: project.id, workspaceId: workspace.id, materials });
  expect(deck).toMatchObject({ workspaceId: workspace.id, project: { id: project.id } });
  expect(t.fake.sessions.at(-1)?.directory).toBe(workspace.directory);
  const { dataDir, fake } = t;
  await t.close();
  t = await createTestApp({ dataDir, fake });
  await isolatedWorkspace(t, project.id);
  t.fake.enqueue(outlineTurn(), WRITER);
  const revise = () => t.call(reviseOutlineOp, { id: deck.id, instruction: '补充细节' });
  await work(revise);
  expect(t.fake.prompts.at(-1)?.directory).toBe(workspace.directory);
  expect((await t.call(releaseDevelopmentWorkspaceOp, { id: workspace.id })).status).toBe(204);
  expect((await revise()).body).toMatchObject({ error: { code: ErrorCode.AssistantWorkspaceUnavailable } });
  const updated = await t.call(updateDeckOp, { id: deck.id, title: '供团队内部使用' });
  expect(updated.body).toMatchObject({ title: '供团队内部使用', materials: deck.materials, workspaceId: workspace.id });
  expect(updated.body.runs).toHaveLength(2);
  expect(t.fake.prompts).toHaveLength(2);
});

it('工作区不改变文稿项目归属，跨项目、缺少归属与失去配置授权均在创建前失败', async () => {
  const { project } = await addProject(t);
  const other = await addProject(t);
  const workspace = await isolatedWorkspace(t, project.id);
  const input = { brief: '整理报告', workspaceId: workspace.id };
  expect((await t.call(createDeckOp, input)).status).toBe(400);
  const misplaced = { brief: input.brief, projectId: project.id, target: { workspaceId: workspace.id } };
  expect((await t.call(createDeckOp, misplaced)).status).toBe(400);
  expect((await t.call(createDeckOp, { ...input, projectId: other.project.id })).body).toMatchObject({
    error: { code: ErrorCode.AssistantWorkspaceUnavailable },
  });
  await writeFile(join(workspace.directory, 'opencode.json'), '{}');
  expect((await t.call(createDeckOp, { ...input, projectId: project.id })).body).toMatchObject({
    error: { code: ErrorCode.AssistantWorkspaceUnavailable },
  });
  expect((await t.call(listDecksOp, {})).body.items).toEqual([]);
  expect(t.fake.prompts).toHaveLength(0);
});

it('文稿从已释放工作区的问答快照推断项目，写作者只在另行指定的工作区读取代码', async () => {
  const { project } = await addProject(t, { files: { 'src/price.ts': 'original\n' } });
  const research = await isolatedWorkspace(t, project.id);
  const code = await isolatedWorkspace(t, project.id);
  await writeFile(join(research.directory, 'src/price.ts'), 'saved evidence\n');
  await writeFile(join(code.directory, 'src/price.ts'), 'current code\n');
  t.fake.enqueue(
    script().callTool('submit_answer', {
      answer: '当时的计价实现见 [1]',
      citations: [{ type: 'file', path: 'src/price.ts', start_line: 1, end_line: 1 }],
    }),
    { agent: 'aw-researcher' },
  );
  const question = await t.call(askKnowledgeOp, {
    projectId: project.id,
    workspaceId: research.id,
    question: '计价规则',
  });
  expect(question.status).toBe(201);
  await t.fake.settled();
  await writeFile(join(research.directory, 'src/price.ts'), 'original\n');
  expect((await t.call(releaseDevelopmentWorkspaceOp, { id: research.id })).status).toBe(204);
  const deck = await outlined({
    brief: '对比历史资料与现有代码',
    workspaceId: code.id,
    materials: [{ kind: 'knowledge', conversationId: question.body.id }],
  });
  expect(deck).toMatchObject({
    project: { id: project.id },
    workspaceId: code.id,
    materials: [{ kind: 'knowledge', refId: question.body.id }],
  });
  const prompt = t.fake.prompts.at(-1);
  expect(prompt?.directory).toBe(code.directory);
  expect(prompt?.text).toContain('saved evidence');
  expect(prompt?.text).not.toContain('current code');
});
