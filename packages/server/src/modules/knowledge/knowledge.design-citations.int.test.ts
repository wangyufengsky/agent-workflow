import { join } from 'node:path';
import {
  askKnowledgeOp,
  CitationProblemCode,
  CitationType,
  createDesignOp,
  DesignCitationState,
  deleteDesignOp,
  ErrorCode,
  followUpKnowledgeOp,
  getKnowledgeOp,
  knowledgeCitationOp,
  McpToolName,
  OPENCODE_AGENT_NAME,
  readProjectDesignSectionOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { addProject } from '../../../test/helpers/tasks.ts';
import { DATABASE_FILE, openDatabase } from '../../core/db/database.ts';
import { createDesignsRepo } from '../designs/index.ts';

const researcher = { agent: OPENCODE_AGENT_NAME.researcher };
const designOnly = { code: false, docs: false, database: false, web: false, design: true };
const exact = '报价 "退款"，路径 C:\\refund。\n下一行说明。';
let t: TestApp;
beforeEach(async () => {
  t = await createTestApp();
});
afterEach(() => t.close());

function writeDesign(designId: string, sectionId: string, markdown: string) {
  const db = openDatabase(join(t.dataDir, DATABASE_FILE), join(import.meta.dirname, '../../../migrations'));
  try {
    const repo = createDesignsRepo(db.db);
    const section = repo.findSection(designId, sectionId);
    if (section === undefined) throw new Error('Missing fixture section');
    repo.updateSection({ ...section, title: '退款规则', blocks: [{ type: 'markdown', markdown }] });
  } finally {
    db.close();
  }
}

async function fixture(markdown: string) {
  const { project } = await addProject(t);
  const { body, status } = await t.call(createDesignOp, { projectId: project.id });
  expect(status).toBe(201);
  const [section] = body.sections;
  if (section === undefined) throw new Error('Missing design section');
  const ref = { designId: body.id, sectionId: section.id };
  writeDesign(ref.designId, ref.sectionId, markdown);
  return { project, ref };
}

const answer = { answer: '已核对。', citations: [] };
function cited(ref: { designId: string; sectionId: string; contentVersion: string }, excerpt: string) {
  return { answer: '见设计 [1]。', citations: [{ type: CitationType.Design, ...ref, excerpt }] };
}

const denied = (code: CitationProblemCode) =>
  expect.objectContaining({
    isError: true,
    result: expect.objectContaining({
      code: ErrorCode.KnowledgeCitationInvalid,
      details: { problems: [expect.objectContaining({ code })] },
    }),
  });

it('按对话保存成功阅读的版本，重启后续问可引用且保留更新和删除前的摘录', async () => {
  const { project, ref } = await fixture('字面反斜杠 a\\nz。' + exact);
  const input = { projectId: project.id, ...ref };
  const current = (await t.call(readProjectDesignSectionOp, input)).body;
  const currentRef = { ...ref, contentVersion: current.contentVersion };
  t.fake.enqueue(
    script()
      .callTool(McpToolName.SearchDesigns, { query: '退款' })
      .callTool(McpToolName.SubmitAnswer, cited(currentRef, exact))
      .callTool(McpToolName.ReadDesignSection, ref)
      .callTool(McpToolName.SubmitAnswer, cited(currentRef, '\nz'))
      .callTool(McpToolName.SubmitAnswer, answer),
    researcher,
  );
  const first = await t.call(askKnowledgeOp, { projectId: project.id, question: '先读设计', sources: designOnly });
  expect(first.status).toBe(201);
  await t.fake.settled();
  expect(t.fake.toolCalls.filter(({ name }) => name === McpToolName.SubmitAnswer)).toEqual([
    denied(CitationProblemCode.DesignExcerptUnread),
    denied(CitationProblemCode.DesignExcerptUnread),
    expect.objectContaining({ isError: false }),
  ]);

  const { dataDir, fake } = t;
  await t.close();
  t = await createTestApp({ dataDir, fake });
  t.fake.enqueue(script().callTool(McpToolName.SubmitAnswer, cited(currentRef, exact)), researcher);
  expect((await t.call(followUpKnowledgeOp, { id: first.body.id, question: '引用上一轮看过的原文' })).status).toBe(200);
  await t.fake.settled();
  const { body: conversation } = await t.call(getKnowledgeOp, { id: first.body.id });
  const turn = conversation.turns.at(-1);
  if (turn === undefined) throw new Error('Missing follow-up turn');
  const saved = { type: CitationType.Design, projectId: project.id, ...currentRef, title: '退款规则', excerpt: exact };
  expect(turn.citations).toEqual([saved]);
  const source = async () => (await t.call(knowledgeCitationOp, { turnId: turn.id, index: 1 })).body;
  expect(await source()).toEqual({ ...saved, state: DesignCitationState.Current });

  for (const [sources, code] of [
    [designOnly, CitationProblemCode.DesignExcerptUnread],
    [{ ...designOnly, code: true, design: false }, CitationProblemCode.SourceNotSelected],
  ] as const) {
    const previous = t.fake.toolCalls.length;
    t.fake.enqueue(
      script().callTool(McpToolName.SubmitAnswer, cited(currentRef, exact)).callTool(McpToolName.SubmitAnswer, answer),
      researcher,
    );
    expect((await t.call(askKnowledgeOp, { projectId: project.id, question: '另一个问答', sources })).status).toBe(201);
    await t.fake.settled();
    expect(t.fake.toolCalls[previous]).toEqual(denied(code));
  }
  writeDesign(ref.designId, ref.sectionId, '退款规则已改写。');
  expect(await source()).toEqual({ ...saved, state: DesignCitationState.Updated });
  expect((await t.call(deleteDesignOp, { id: ref.designId })).status).toBe(204);
  expect(await source()).toEqual({ ...saved, state: DesignCitationState.Deleted });
});

it('摘录只可跨连续阅读页，不能拼接跳过的区间', async () => {
  const crossing = '连页摘录含 "引号" 和 \\ 路径。\n原文结束。';
  const { project, ref } = await fixture('前'.repeat(4300) + crossing + '后'.repeat(100));
  const input = { projectId: project.id, ...ref };
  const before = (await t.call(readProjectDesignSectionOp, input)).body;
  if (before.nextOffset === null) throw new Error('Fixture needs two pages');
  const after = (await t.call(readProjectDesignSectionOp, { ...input, offset: before.nextOffset })).body;
  const start = after.content.indexOf(JSON.stringify(crossing).slice(1, -1)) + before.nextOffset;
  expect(start).toBeGreaterThan(before.nextOffset);
  const offset = start - before.content.length + 8;
  const boundary = offset + before.content.length;
  const current = { ...ref, contentVersion: before.contentVersion };
  t.fake.enqueue(
    script()
      .callTool(McpToolName.ReadDesignSection, { ...ref, offset })
      .callTool(McpToolName.ReadDesignSection, { ...ref, offset: boundary + 1 })
      .callTool(McpToolName.SubmitAnswer, cited(current, crossing))
      .callTool(McpToolName.ReadDesignSection, { ...ref, offset: boundary })
      .callTool(McpToolName.SubmitAnswer, cited(current, crossing)),
    researcher,
  );
  const asked = await t.call(askKnowledgeOp, { projectId: project.id, question: '引用连页原文', sources: designOnly });
  expect(asked.status).toBe(201);
  await t.fake.settled();
  expect(t.fake.toolCalls.filter(({ name }) => name === McpToolName.SubmitAnswer)).toEqual([
    denied(CitationProblemCode.DesignExcerptUnread),
    expect.objectContaining({ isError: false }),
  ]);
});
