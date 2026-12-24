import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  askKnowledgeOp,
  CitationProblemCode,
  ComparisonSide,
  ComparisonStep,
  createConversationOp,
  createDbConnectionOp,
  createDesignOp,
  createInitiativeOp,
  createTaskOp,
  DATA_EXPLORER_KEY,
  DbTlsMode,
  DbType,
  type DesignBlock,
  DesignDiagramKind,
  DesignEvidenceClass,
  DesignReviewState,
  DesignStatus,
  ErrorCode,
  followUpKnowledgeOp,
  GENERAL_DESIGN_TEMPLATE_KEY,
  getDesignOp,
  getKnowledgeOp,
  getKnowledgeSourceOptionsOp,
  type KnowledgeSources,
  KnowledgeTurnStatus,
  MCP_APP_CALL,
  MCP_TOOL_PREFIX,
  McpToolName,
  NodeStatus,
  OPENCODE_AGENT_NAME,
  readProjectDesignSectionOp,
  reviseDesignSectionOp,
  SYSTEM_COMPARE_WORKFLOW_KEY,
  searchProjectDesignsOp,
  sendAssistantMessageOp,
  setProjectDbConnectionsOp,
  startTaskOp,
  TRANSACTION_EXPLORER_KEY,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { expectAttemptPermissions } from '../../../test/helpers/attempt-permissions.ts';
import { testCipher } from '../../../test/helpers/cipher.ts';
import { addProject, nodeReaches, workflowId } from '../../../test/helpers/tasks.ts';
import { DATABASE_FILE, openDatabase } from '../../core/db/database.ts';
import { createDesignsRepo } from './index.ts';

let t: TestApp;
beforeEach(async () => {
  t = await createTestApp({ cipher: testCipher });
});
afterEach(() => t.close());

function withRepo<T>(action: (repo: ReturnType<typeof createDesignsRepo>) => T) {
  const db = openDatabase(join(t.dataDir, DATABASE_FILE), join(import.meta.dirname, '../../../migrations'));
  try {
    return action(createDesignsRepo(db.db));
  } finally {
    db.close();
  }
}

async function seedDesign(
  projectId: string,
  title: string,
  ready: boolean,
  updatedAt: number,
  templateKey = GENERAL_DESIGN_TEMPLATE_KEY,
  blocks: DesignBlock[] = [{ type: 'markdown', markdown: '内部正文' }],
) {
  const { status, body } = await t.call(createDesignOp, { projectId, templateKey });
  expect(status).toBe(201);
  withRepo((repo) => {
    repo.updateDesign(body.id, { title, outlineConfirmedAt: 1, updatedAt });
    repo.listSections(body.id).forEach((section, index) => {
      if (ready || index === 0) repo.updateSection({ ...section, blocks: index === 0 ? blocks : [] });
    });
  });
  const design = (await t.call(getDesignOp, { id: body.id })).body;
  expect(design.status).toBe(ready ? DesignStatus.Ready : DesignStatus.Incomplete);
  return design;
}

async function firstBreakdown(projectId: string, requirement: string, baseBranch = 'release') {
  t.fake.enqueue(script().hang(), { agent: 'aw-code-reviewer' });
  const result = await t.call(createInitiativeOp, { projectId, baseBranch, requirement });
  expect(result.status).toBe(201);
  const prompt = t.fake.prompts.find(({ text }) => text.includes(requirement));
  if (prompt === undefined) throw new Error('Missing breakdown prompt');
  expect(t.fake.prompts.filter(({ sessionId }) => sessionId === prompt.sessionId)).toHaveLength(1);
  return prompt.text;
}

it('需求拆解从目标分支的设计快照保留章节、交易与依赖出处', async () => {
  const { project, repo } = await addProject(t, { files: { 'src/api.ts': 'export const version = 1;' } });
  const base = await repo.git('rev-parse', 'HEAD');
  await repo.git('branch', 'release');
  await seedDesign(project.id, '未完成设计章节', false, 30);
  expect(await firstBreakdown(project.id, '拆解没有就绪设计的需求')).not.toContain('<project-design-context>');
  const path = 'src/api.ts';
  const diagramId = 'refund-flow';
  const evidence = { evidenceClass: DesignEvidenceClass.Static, relPath: path, lineStart: 1, lineEnd: 1 };
  const matching = await seedDesign(project.id, '发行分支已有交易章节', true, 10, GENERAL_DESIGN_TEMPLATE_KEY, [
    {
      type: 'submodule',
      id: 'settlement',
      title: '结算模块',
      summary: '内部正文',
      files: [path],
      behaviors: [{ title: '核对手续费', markdown: '内部行为说明', evidence: [evidence] }],
    },
    { type: 'transaction', title: '退款交易', code: 'REFUND', diagramId, evidence: [evidence] },
  ]);
  const chapter = firstSection(matching);
  const chapterTitle = '发行版退款链路';
  withRepo((designRepo) => {
    const saved = designRepo.findSection(matching.id, chapter.id);
    if (saved === undefined) throw new Error('Missing matching section');
    designRepo.updateSection({ ...saved, title: chapterTitle, scopePaths: [path] });
    designRepo.insertDiagrams([
      {
        id: diagramId,
        designId: matching.id,
        sectionId: chapter.id,
        kind: DesignDiagramKind.BusinessFlow,
        title: '退款证据图',
        updatedAt: 10,
        nodes: [
          { id: 'refund', label: '退款入口' },
          { id: 'fee', label: '手续费计算' },
        ],
        edges: [
          {
            id: 'refund-fee',
            from: 'refund',
            to: 'fee',
            kind: 'calls',
            label: '退款调用手续费',
            evidenceClass: DesignEvidenceClass.Static,
            evidencePath: path,
            lineStart: 1,
            lineEnd: 1,
          },
        ],
      },
    ]);
  });
  const revising = await seedDesign(project.id, '正在修改的设计章节', true, 50);
  const section = revising.sections[0];
  if (section === undefined) throw new Error('Missing section');
  t.fake.enqueue(script().hang(), { agent: 'aw-designer' });
  const revise = await t.call(reviseDesignSectionOp, {
    id: revising.id,
    sectionId: section.id,
    instruction: '补充接口关系',
  });
  expect(revise.status).toBe(200);
  expect(revise.body.status).toBe(DesignStatus.Generating);
  await writeFile(join(repo.path, 'src/api.ts'), 'export const version = 2;');
  await repo.git('commit', '-am', 'Advance checkout');
  const latest = await seedDesign(project.id, '其他版本就绪章节', true, 40);
  const prompt = await firstBreakdown(project.id, '拆解发行分支上的需求');
  expect(prompt).toContain(
    JSON.stringify({
      designId: matching.id,
      match: 'exact',
      baselineSha: base,
      targetSha: base,
      branch: matching.branch,
      dirty: false,
      coverage: { doneSections: matching.doneSections, totalSections: matching.totalSections },
    }),
  );
  expect(prompt).toContain(JSON.stringify({ section: chapter.id, title: chapterTitle, kind: chapter.kind, path }));
  expect(prompt).toContain(JSON.stringify({ module: '结算模块', section: chapter.id, path }));
  expect(prompt).toContain(
    JSON.stringify({ transaction: '退款交易', section: chapter.id, code: 'REFUND', diagram: diagramId }),
  );
  expect(prompt).toContain(
    JSON.stringify({
      dependency: '退款调用手续费',
      section: chapter.id,
      from: '退款入口',
      to: '手续费计算',
      evidenceClass: DesignEvidenceClass.Static,
      path,
      line: 1,
    }),
  );
  expect(prompt).toContain('git show <targetSha>:<仓库相对路径>');
  expect(prompt).not.toContain(latest.id);
  expect(prompt).not.toContain(revising.id);
  expect(prompt).not.toContain('内部正文');

  await writeFile(join(repo.path, 'src/api.ts'), 'export const version = 3;');
  await repo.git('commit', '-am', 'Advance past saved design');
  const next = await repo.git('rev-parse', 'HEAD');
  await repo.git('branch', 'next');
  const reference = await firstBreakdown(project.id, '拆解没有精确快照的需求', 'next');
  expect(reference).toContain(
    JSON.stringify({
      designId: latest.id,
      match: 'reference',
      baselineSha: latest.commitSha,
      targetSha: next,
      branch: latest.branch,
      dirty: false,
      coverage: { doneSections: latest.doneSections, totalSections: latest.totalSections },
    }),
  );
});

it('详细设计只在启动步骤注入相对任务基线的参考目录', async () => {
  const { project, repo } = await addProject(t, { files: { 'src/api.ts': 'export const version = 1;' } });
  const oldSha = await repo.git('rev-parse', 'HEAD');
  const design = await seedDesign(project.id, '旧版接口目录', true, 1);
  await writeFile(join(repo.path, 'src/api.ts'), 'export const version = 2;');
  await repo.git('commit', '-am', 'Change the worktree baseline');
  const { body: task, status } = await t.call(createTaskOp, {
    projectId: project.id,
    workflowId: await workflowId(t, 'detailed_design'),
    requirement: '写一份接口的详细设计',
    start: false,
  });
  expect(status).toBe(201);
  t.fake.enqueue(script().callTool('submit_result', { summary: '已梳理接口' }), { title: '· 梳理现状' });
  t.fake.enqueue(script().edit('api.md', '# 接口设计').callTool('submit_result', { summary: '设计已提交' }), {
    title: '· 编写详细设计',
  });
  const writing = nodeReaches(t, 'write', NodeStatus.Verifying);
  await t.call(startTaskOp, { id: task.id });
  await writing;
  const surveyPrompt = t.fake.prompts.find(({ text }) => text.includes('旧版接口目录'));
  expect(surveyPrompt?.text).toContain(`"designId":"${design.id}","title":"旧版接口目录","baselineSha":"${oldSha}"`);
  expect(t.fake.prompts.filter(({ text }) => text.includes('<project-design-context>'))).toHaveLength(1);
});

const researcher = { agent: OPENCODE_AGENT_NAME.researcher };
const codeOnly: KnowledgeSources = { code: true, docs: false, database: false, web: false };

const answer = () => script().callTool(McpToolName.SubmitAnswer, { answer: '已核对。', citations: [] });

function researchPrompt(question: string) {
  const prompt = t.fake.prompts.find(({ text }) => text.includes(question));
  if (prompt === undefined) throw new Error('Missing research prompt');
  expect(prompt.agent).toBe(researcher.agent);
  return prompt;
}

async function askWithSources(
  projectId: string,
  question: string,
  sources: KnowledgeSources | undefined,
  turn = answer(),
) {
  t.fake.enqueue(turn, researcher);
  const result = await t.call(askKnowledgeOp, { projectId, question, sources });
  expect(result.status, JSON.stringify(result.body)).toBe(201);
  await t.fake.settled();
  return { conversation: result.body, prompt: researchPrompt(question) };
}

const designOnly: KnowledgeSources = { ...codeOnly, code: false, design: true };
const longBody = '退款数据🎯，用于覆盖 Unicode 分页。'.repeat(470);

function firstSection(design: Awaited<ReturnType<typeof seedDesign>>) {
  const first = design.sections[0];
  if (first === undefined) throw new Error('Missing design section');
  return first;
}

it('三类多版本设计按完整标识符、标题、正文排序并可读完长章节', async () => {
  const { project } = await addProject(t, {
    files: {
      'src/api.ts': 'export const version = 1;',
      'src/data.ts': 'export const records = [];',
      'src/unassigned.ts': 'export const unassigned = true;',
    },
  });
  const staticEvidence = {
    evidenceClass: DesignEvidenceClass.Static,
    relPath: 'src/api.ts',
    lineStart: 1,
    lineEnd: 1,
  };
  const transaction = await seedDesign(project.id, '交易设计', true, 8, TRANSACTION_EXPLORER_KEY, [
    {
      type: 'transaction',
      title: '退款交易',
      code: 'REFUND',
      diagramId: 'refund',
      fields: [{ name: '对账字段名', steps: ['settle'], description: '字段路径', evidence: [staticEvidence] }],
      boundaries: [{ name: '幂等边界名', steps: ['settle'], description: '边界详情', evidence: [staticEvidence] }],
      evidence: [staticEvidence, { evidenceClass: DesignEvidenceClass.Inferred, rationale: '清算证据说明' }],
    },
  ]);
  const oldTransaction = await seedDesign(project.id, '旧交易设计', true, 1, TRANSACTION_EXPLORER_KEY);
  const sql = await seedDesign(project.id, 'SQL 设计', true, 7, DATA_EXPLORER_KEY, [
    {
      type: 'markdown',
      markdown:
        longBody +
        ' SQL: SELECT id\nFROM refund_log\nJOIN refund_detail ON refund_log.id = refund_detail.id；普通正文词：费率',
    },
    {
      type: 'code',
      title: '数据处理片段',
      language: 'typescript',
      relPath: 'src/data.ts',
      lineStart: 1,
      lineEnd: 1,
      code: 'export const records = [];',
    },
  ]);
  const oldSql = await seedDesign(project.id, '旧 SQL 设计', true, 2, DATA_EXPLORER_KEY);
  const architecture = await seedDesign(project.id, '架构设计', true, 9, GENERAL_DESIGN_TEMPLATE_KEY, [
    { type: 'markdown', title: 'REFUND 与 refund_log、refund_detail 的费率说明', markdown: '见交易与数据设计' },
  ]);
  const oldArchitecture = await seedDesign(project.id, '旧架构设计', true, 3);

  const [, secondTransactionSection] = transaction.sections;
  if (secondTransactionSection === undefined) throw new Error('Missing transaction section');
  withRepo((repo) => {
    const path = repo.listFiles(transaction.id).find(({ relPath }) => relPath === 'src/api.ts');
    if (path === undefined) throw new Error('Missing scanned file');
    repo.updateFile({ ...path, sectionId: secondTransactionSection.id });
  });

  const designs = t.app.services.designs;
  const result = designs.search(project.id, { query: '退款' });
  expect(result.items.map(({ sectionId }) => sectionId)).toEqual([firstSection(transaction).id, firstSection(sql).id]);
  expect(
    designs
      .search(project.id, { query: 'refund' })
      .items.map(({ designId }) => designId)
      .slice(0, 2),
  ).toEqual([transaction.id, architecture.id]);
  expect(designs.search(project.id, { query: 'refund_log' }).items.map(({ designId }) => designId)).toEqual([
    sql.id,
    architecture.id,
  ]);
  const joinResult = await t.call(searchProjectDesignsOp, { projectId: project.id, query: 'refund_detail' });
  expect(joinResult.status).toBe(200);
  expect(joinResult.body.items.map(({ designId }) => designId)).toEqual([sql.id, architecture.id]);
  const pathsCases = [
    { designId: transaction.id, query: 'src/unassigned.ts', sections: [null] },
    {
      designId: transaction.id,
      query: 'src/api.ts',
      sections: [firstSection(transaction).id, secondTransactionSection.id],
    },
    { designId: sql.id, query: 'src/data.ts', sections: [firstSection(sql).id] },
  ];
  for (const { designId, query, sections } of pathsCases) {
    expect(designs.search(project.id, { designId, query }).items.map(({ sectionId }) => sectionId)).toEqual(sections);
  }
  for (const query of ['对账字段名', '幂等边界名', '清算证据说明']) {
    expect(designs.search(project.id, { query }).items.map(({ sectionId }) => sectionId)).toEqual([
      firstSection(transaction).id,
    ]);
  }
  expect(designs.search(project.id, { query: '费率' }).items.map(({ designId }) => designId)).toEqual([
    architecture.id,
    sql.id,
  ]);
  expect(designs.search(project.id, {}).items.map(({ designId }) => designId)).toEqual([
    sql.id,
    oldSql.id,
    architecture.id,
    oldArchitecture.id,
    transaction.id,
    oldTransaction.id,
  ]);

  const ref = { designId: sql.id, sectionId: firstSection(sql).id };
  const read = await t.call(readProjectDesignSectionOp, { projectId: project.id, ...ref });
  expect(read.status).toBe(200);
  const first = read.body;
  const pages = [first.content];
  let offset = first.nextOffset;
  expect(offset).toBeGreaterThan(0);
  while (offset !== null) {
    const next = designs.readProjectSection(project.id, { ...ref, offset });
    expect(next.contentVersion).toBe(first.contentVersion);
    expect(next.content).not.toMatch(/[\uD800-\uDBFF]$/u);
    pages.push(next.content);
    offset = next.nextOffset;
  }
  expect(JSON.parse(pages.join(''))).toMatchObject({ blocks: firstSection(sql).blocks });

  const section = withRepo((repo) => repo.findSection(sql.id, ref.sectionId));
  if (section === undefined) throw new Error('Missing SQL section');
  withRepo((repo) => repo.updateSection({ ...section, reviewState: DesignReviewState.Passed, updatedAt: 10 }));
  expect(designs.readProjectSection(project.id, ref).contentVersion).toBe(first.contentVersion);
  withRepo((repo) => repo.updateSection({ ...section, blocks: [{ type: 'markdown', markdown: '改写正文' }] }));
  expect(designs.readProjectSection(project.id, ref).contentVersion).not.toBe(first.contentVersion);

  const { project: other } = await addProject(t);
  const foreignSearch = await t.call(searchProjectDesignsOp, { projectId: other.id, designId: sql.id });
  expect(foreignSearch.status).toBe(404);
  expect(foreignSearch.raw.json()).toMatchObject({ error: { code: ErrorCode.NotFound } });
  const foreignRead = await t.call(readProjectDesignSectionOp, { projectId: other.id, ...ref });
  expect(foreignRead.status).toBe(404);
  expect(foreignRead.raw.json()).toMatchObject({ error: { code: ErrorCode.NotFound } });
  expect(() =>
    designs.readProjectSection(project.id, { designId: sql.id, sectionId: firstSection(transaction).id }),
  ).toThrow(expect.objectContaining({ code: ErrorCode.NotFound }));

  const { prompt } = await askWithSources(project.id, '已有系统设计有哪些？', designOnly);
  const context = /\n\n<project-design-context>[\s\S]+?<\/project-design-context>/.exec(prompt.text)?.[0];
  if (context === undefined) throw new Error('Missing project design context');
  expect(context).toContain(
    JSON.stringify({
      targetSha: null,
      entries: [architecture, transaction, sql].map((design) => ({
        templateKey: design.templateKey,
        designId: design.id,
        title: design.title,
        baselineSha: design.commitSha,
        branch: design.branch,
        dirty: false,
        otherVersions: 1,
      })),
    }),
  );
});

it('操作省略来源时保存项目默认值，显式关闭则拦截设计工具', async () => {
  const { project } = await addProject(t, { files: { 'src/api.ts': 'export const version = 1;' } });
  const design = await seedDesign(project.id, '项目退款设计', true, 5);
  const { status, body } = await t.call(getKnowledgeSourceOptionsOp, { projectId: project.id });
  expect(status).toBe(200);
  expect(body).toEqual({
    defaults: { code: true, docs: true, database: false, design: true, web: false },
    designCount: 1,
    databaseCount: 0,
  });
  const connection = await t.call(createDbConnectionOp, {
    name: '退款查询库',
    type: DbType.Mysql,
    host: '127.0.0.1',
    port: 3306,
    database: 'refunds',
    username: 'researcher',
    password: '',
    tlsMode: DbTlsMode.Off,
  });
  expect(connection.status).toBe(201);
  expect(
    (await t.call(setProjectDbConnectionsOp, { id: project.id, connectionIds: [connection.body.id] })).status,
  ).toBe(200);
  const ref = { designId: design.id, sectionId: firstSection(design).id };
  const ask = (sources: KnowledgeSources | undefined) =>
    askWithSources(
      project.id,
      sources === undefined ? '按默认来源问退款' : '只查代码的退款问答',
      sources,
      script()
        .callTool(McpToolName.SearchDesigns, { query: '退款' })
        .callTool(McpToolName.ReadDesignSection, ref)
        .callTool(McpToolName.DbListConnections, {})
        .callTool(McpToolName.SubmitAnswer, { answer: '已核对。', citations: [] }),
    );
  const linkedDefaults = (await t.call(getKnowledgeSourceOptionsOp, { projectId: project.id })).body.defaults;
  expect(linkedDefaults).toEqual({ ...body.defaults, database: true });
  const automatic = await ask(undefined);
  const explicit = await ask({ ...codeOnly, design: false });
  for (const [asked, expected] of [
    [automatic, linkedDefaults],
    [explicit, { ...codeOnly, design: false }],
  ] as const) {
    const stored = (await t.call(getKnowledgeOp, { id: asked.conversation.id })).body;
    expect(stored.sources).toEqual(expected);
    const calls = t.fake.toolCalls.filter(({ sessionId }) => sessionId === asked.prompt.sessionId);
    for (const name of [McpToolName.SearchDesigns, McpToolName.ReadDesignSection]) {
      expect(calls.find((call) => call.name === name)).toMatchObject(
        expected.design ? { isError: false } : { isError: true, result: { code: ErrorCode.McpToolNotAllowed } },
      );
    }
    expect(calls.find(({ name }) => name === McpToolName.DbListConnections)).toMatchObject({
      isError: false,
      result: { connections: expected.database ? [expect.objectContaining({ name: connection.body.name })] : [] },
    });
  }
});

it('问答、项目助手与开发节点经 MCP 查询和读取，未授权设计的旧问答续问被拒绝', async () => {
  const { project } = await addProject(t, { files: { 'src/api.ts': 'export const version = 1;' } });
  const design = await seedDesign(project.id, '退款设计', true, 5);
  const section = firstSection(design);
  const ref = { designId: design.id, sectionId: section.id };
  const search = { query: '退款' };
  const queryDesign = () =>
    script().callTool(McpToolName.SearchDesigns, search).callTool(McpToolName.ReadDesignSection, ref);
  const asks = queryDesign()
    .callTool(McpToolName.ReadOfficeFile, { path: 'report.docx' })
    .callTool(McpToolName.SubmitAnswer, {
      answer: '源码引用 [1]。',
      citations: [{ type: 'file', path: 'src/not-found.ts', start_line: 1, end_line: 1 }],
    })
    .callTool(McpToolName.SubmitAnswer, { answer: '已核对。', citations: [] });
  const { conversation, prompt } = await askWithSources(project.id, '第一次查设计', designOnly, asks);
  expect(prompt.text).toContain('<project-design-context>');
  expect(conversation.sources).toEqual(designOnly);
  expect(t.fake.toolCalls.find(({ name }) => name === McpToolName.SubmitAnswer)).toMatchObject({
    isError: true,
    result: {
      code: ErrorCode.KnowledgeCitationInvalid,
      details: { problems: [expect.objectContaining({ code: CitationProblemCode.SourceNotSelected })] },
    },
  });
  const researchSession = t.fake.sessions.find(({ id }) => id === prompt.sessionId);
  const deniedRules = ['read', 'glob', 'grep', 'bash', MCP_TOOL_PREFIX + McpToolName.ReadOfficeFile].map(
    (permission) => ({
      permission,
      action: 'deny',
      pattern: '*',
    }),
  );
  expectAttemptPermissions(researchSession?.permission, deniedRules, McpToolName.SubmitAnswer);
  expect(t.fake.toolCalls.find(({ name }) => name === McpToolName.ReadOfficeFile)).toMatchObject({
    isError: true,
    result: { code: ErrorCode.McpToolNotAllowed },
  });
  expect((await t.call(getKnowledgeOp, { id: conversation.id })).body.turns[0]?.status).toBe(
    KnowledgeTurnStatus.Answered,
  );

  t.fake.enqueue(answer(), researcher);
  const followUp = '续问已有设计';
  expect((await t.call(followUpKnowledgeOp, { id: conversation.id, question: followUp })).status).toBe(200);
  await t.fake.settled();
  const second = researchPrompt(followUp);
  expect(second.sessionId).toBe(prompt.sessionId);
  expect(second.text).not.toContain('<project-design-context>');
  expectAttemptPermissions(
    t.fake.sessions.find(({ id }) => id === second.sessionId)?.permission,
    deniedRules,
    McpToolName.SubmitAnswer,
  );

  const { conversation: old, prompt: oldPrompt } = await askWithSources(project.id, '旧问答', codeOnly);
  expect(oldPrompt.text).not.toContain('<project-design-context>');
  using oldDb = new DatabaseSync(join(t.dataDir, DATABASE_FILE));
  oldDb.prepare('UPDATE knowledge_conversations SET sources = ? WHERE id = ?').run(JSON.stringify(codeOnly), old.id);
  expect((await t.call(getKnowledgeOp, { id: old.id })).body.sources).not.toHaveProperty('design');
  t.fake.enqueue(
    queryDesign().callTool(McpToolName.SubmitAnswer, { answer: '来源未授权。', citations: [] }),
    researcher,
  );
  expect((await t.call(followUpKnowledgeOp, { id: old.id, question: '续问时查设计' })).status).toBe(200);
  await t.fake.settled();
  expect(researchPrompt('续问时查设计').sessionId).toBe(oldPrompt.sessionId);

  const assistant = await t.call(createConversationOp, { projectId: project.id });
  expect(assistant.status).toBe(201);
  t.fake.enqueue(
    script().callDeferredTool(McpToolName.SearchDesigns, search).callDeferredTool(McpToolName.ReadDesignSection, ref),
  );
  const sent = await t.call(sendAssistantMessageOp, {
    id: assistant.body.id,
    text: '查询退款设计',
    context: { page: 'home', params: {} },
  });
  expect(sent.status).toBe(200);
  await t.fake.settled();

  const { body: task } = await t.call(createTaskOp, {
    projectId: project.id,
    workflowId: await workflowId(t, 'detailed_design'),
    requirement: '梳理退款接口',
    start: false,
  });
  t.fake.enqueue(queryDesign().callTool(McpToolName.SubmitResult, { summary: '已梳理退款接口' }), {
    title: '· 梳理现状',
  });
  t.fake.enqueue(script().edit('api.md', '# 接口设计').callTool(McpToolName.SubmitResult, { summary: '设计已提交' }), {
    title: '· 编写详细设计',
  });
  const completed = nodeReaches(t, 'write', NodeStatus.Verifying);
  expect((await t.call(startTaskOp, { id: task.id })).status).toBe(200);
  await completed;
  await t.fake.settled();

  for (const name of [McpToolName.SearchDesigns, McpToolName.ReadDesignSection]) {
    const calls = t.fake.toolCalls.filter(
      (call) => call.name === name || (call.name === MCP_APP_CALL && call.requestedName === name),
    );
    expect(calls.map((c) => c.name)).toEqual([name, name, MCP_APP_CALL, name]);
    const payload =
      name === McpToolName.SearchDesigns
        ? { items: [expect.objectContaining({ designId: design.id })], nextPage: null }
        : { title: section.title, generated: true, nextOffset: null };
    expect(calls.map(({ isError, result }) => ({ isError, result }))).toEqual([
      { isError: false, result: expect.objectContaining(payload) },
      { isError: true, result: expect.objectContaining({ code: ErrorCode.McpToolNotAllowed }) },
      { isError: false, result: expect.objectContaining(payload) },
      { isError: false, result: expect.objectContaining(payload) },
    ]);
  }
});

it('比对节点按任务选择设计来源，普通节点和问答不能访问老侧', async () => {
  const { project } = await addProject(t);
  const { project: oldProject } = await addProject(t);
  const current = await seedDesign(project.id, '同名退款设计', true, 5);
  const old = await seedDesign(oldProject.id, '同名退款设计', true, 5);
  const query = { query: '同名退款' };
  t.fake.enqueue(
    script()
      .callTool(McpToolName.SearchDesigns, query)
      .callTool(McpToolName.SearchDesigns, { ...query, side: ComparisonSide.Old })
      .callTool(McpToolName.SearchDesigns, { designId: current.id, side: ComparisonSide.Old })
      .callTool(McpToolName.ReadDesignSection, { designId: old.id, sectionId: firstSection(old).id })
      .callTool(McpToolName.SubmitResult, {
        summary: '已核对两侧',
        comparison: { stage: ComparisonStep.Inventory, rows: [], gaps: [] },
      }),
    { title: '交易清单' },
  );
  const inventory = nodeReaches(t, ComparisonStep.Inventory, NodeStatus.AwaitingAcceptance);
  expect(
    (
      await t.call(createTaskOp, {
        projectId: project.id,
        workflowId: await workflowId(t, SYSTEM_COMPARE_WORKFLOW_KEY),
        requirement: '比对退款',
        comparison: { oldProjectId: oldProject.id },
      })
    ).status,
  ).toBe(201);
  await inventory;
  await t.fake.settled();
  const waitingReview = nodeReaches(t, 'locate', NodeStatus.Done);
  t.fake.enqueue(
    script()
      .callTool(McpToolName.SearchDesigns, { ...query, side: ComparisonSide.Old })
      .callTool(McpToolName.SubmitResult, { summary: '定位完成' }),
    { title: '定位根因' },
  );
  expect(
    (
      await t.call(createTaskOp, {
        projectId: project.id,
        workflowId: await workflowId(t, 'bugfix'),
        requirement: '修改退款',
      })
    ).status,
  ).toBe(201);
  await waitingReview;
  await t.fake.settled();
  await askWithSources(
    project.id,
    '请从来源设计中查询退休交易的历史标识',
    designOnly,
    script()
      .callTool(McpToolName.SearchDesigns, { ...query, side: ComparisonSide.Old })
      .callTool(McpToolName.SubmitAnswer, { answer: '无老侧资料', citations: [] }),
  );
  expect(t.fake.toolCalls.filter(({ name }) => name === McpToolName.SearchDesigns).map(({ result }) => result)).toEqual(
    [
      expect.objectContaining({ items: [expect.objectContaining({ designId: current.id })] }),
      expect.objectContaining({ items: [expect.objectContaining({ designId: old.id })] }),
      expect.objectContaining({ code: ErrorCode.NotFound }),
      expect.objectContaining({ code: ErrorCode.McpToolNotAllowed }),
      expect.objectContaining({ code: ErrorCode.McpToolNotAllowed }),
    ],
  );
  expect(t.fake.toolCalls.find(({ name }) => name === McpToolName.ReadDesignSection)?.result).toMatchObject({
    code: ErrorCode.NotFound,
  });
});
