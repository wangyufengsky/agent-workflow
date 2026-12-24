import { randomBytes } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AttemptKind,
  answerDraft,
  askKnowledgeOp,
  CitationType,
  createDesignOp,
  createProjectOp,
  DesignCitationState,
  getKnowledgeOp,
  getRuntimeOp,
  InboxKind,
  InboxStatus,
  KnowledgeTurnStatus,
  knowledgeCitationOp,
  MCP_TOOL_PREFIX,
  McpToolName,
  openAssistantSourceOp,
  resolveInboxOp,
  ServerEventType,
  sendAssistantMessageOp,
  type TranscriptEntry,
  type TranscriptPage,
  updateSettingsOp,
} from '@aw/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DATABASE_FILE, openDatabase } from '../packages/server/src/core/db/database.ts';
import { createDesignsRepo } from '../packages/server/src/modules/designs/index.ts';
import { runGit } from '../packages/server/src/modules/git/index.ts';
import { createTestApp, type TestApp } from '../packages/server/test/helpers/app.ts';
import { threeCheckouts } from '../packages/server/test/helpers/checkouts.ts';
import { waitForEvent } from '../packages/server/test/helpers/events.ts';
import { TEST_MODEL } from '../packages/server/test/helpers/model.ts';

/** K-10, K-15: one real question (its answer streams as a draft before it is submitted) to the knowledge researcher (07 §6), the free test model, the `ts-stats` fixture. */
const TURN_TIMEOUT_MS = 10 * 60_000;
const IDENTITY = ['-c', 'user.name=aw-live', '-c', 'user.email=aw-live@example.com'];
/** `median` in `live/fixtures/ts-stats/src/stats.ts`: the answer must cite lines of it. */
const MEDIAN_LINES = { first: 8, last: 13 };

let t: TestApp;
let projectId: string;
/** Permission requests of the researcher, allowed once like a user would (its bash is read-only, D69). */
const asked: string[] = [];

beforeAll(async () => {
  t = await createTestApp({ realOpencode: true });
  await t.app.start(t.port);
  const { body: runtime } = await t.call(getRuntimeOp, {});
  if (runtime.status !== 'ready') throw new Error(`opencode is not ready: ${runtime.status}`);
  await t.call(updateSettingsOp, { 'ai.defaultModel': TEST_MODEL });
  const repo = await realpath(await mkdtemp(join(tmpdir(), 'aw-live-knowledge-')));
  await cp(new URL('fixtures/ts-stats', import.meta.url).pathname, repo, { recursive: true });
  await runGit(['init', '-q', '-b', 'main'], { cwd: repo });
  await runGit([...IDENTITY, 'add', '-A'], { cwd: repo });
  await runGit([...IDENTITY, 'commit', '-q', '-m', 'init'], { cwd: repo });
  projectId = (await t.call(createProjectOp, { repoPath: repo })).body.id;
  t.app.events.subscribe((event) => {
    if (event.type !== ServerEventType.InboxUpdated || event.data.item.status !== InboxStatus.Open) return;
    const { item } = event.data;
    if (item.kind !== InboxKind.Permission) return;
    asked.push(`${item.payload.permission}: ${item.payload.patterns.join(' | ')}`);
    void t.call(resolveInboxOp, { id: item.id, response: { decision: 'once' } });
  });
}, 60_000);
afterAll(() => t.close());

describe('@live 知识问答', () => {
  it(
    '项目设计问答读取并引用保存的交易和 SQL 章节',
    async () => {
      const evidence = '退款使用 REFUND-417；退款台账保存在 refund_ledger_417 表。';
      const { body: design, status } = await t.call(createDesignOp, { projectId });
      expect(status).toBe(201);
      const db = openDatabase(
        join(t.dataDir, DATABASE_FILE),
        join(import.meta.dirname, '../packages/server/migrations'),
      );
      try {
        const repo = createDesignsRepo(db.db);
        repo.updateDesign(design.id, { outlineConfirmedAt: 1 });
        for (const section of repo.listSections(design.id)) {
          repo.updateSection({
            ...section,
            title: '退款交易与 SQL',
            blocks: [{ type: 'markdown', markdown: evidence }],
          });
        }
      } finally {
        db.close();
      }
      const ended = waitForEvent(
        t.app.events,
        ServerEventType.AttemptUpdated,
        (event) => event.attempt.kind === AttemptKind.Research && event.attempt.endedAt !== null,
        TURN_TIMEOUT_MS,
      );
      const asked = await t.call(askKnowledgeOp, {
        projectId,
        question: '请只用已保存的项目设计查找退款。交易码是什么？退款台账写入哪张表？请引用读到的设计章节原文。',
        sources: { code: false, docs: false, database: false, web: false, design: true },
      });
      expect(asked.status).toBe(201);
      await ended;
      const { body: conversation } = await t.call(getKnowledgeOp, { id: asked.body.id });
      const turn = conversation.turns[0];
      if (turn === undefined) throw new Error('Missing design knowledge turn');
      const transcript = join(t.dataDir, 'runs', 'knowledge', `${turn.attempt.id}.jsonl`);
      const entries: TranscriptEntry[] = (await readFile(transcript, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      const tools = entries.flatMap((entry) =>
        entry.kind === 'tool_result' ? [{ name: entry.data.tool, status: entry.data.status }] : [],
      );
      await mkdir(new URL('reports', import.meta.url), { recursive: true });
      const report = new URL(
        `reports/knowledge-design-${new Date().toISOString().replaceAll(':', '-')}.json`,
        import.meta.url,
      );
      await writeFile(
        report,
        JSON.stringify(
          {
            model: TEST_MODEL,
            status: turn.status,
            error: turn.attempt.error,
            tools,
            answer: turn.answer,
            citations: turn.citations,
          },
          null,
          2,
        ),
      );
      for (const name of [McpToolName.SearchDesigns, McpToolName.ReadDesignSection]) {
        expect(tools).toContainEqual({ name: MCP_TOOL_PREFIX + name, status: 'completed' });
      }
      expect(tools.map(({ name }) => name)).not.toContain('bash');
      expect(turn.status).toBe(KnowledgeTurnStatus.Answered);
      expect(turn.answer).toContain('REFUND-417');
      expect(turn.answer).toContain('refund_ledger_417');
      const at = turn.citations.findIndex(({ type }) => type === CitationType.Design);
      expect(at).toBeGreaterThanOrEqual(0);
      const cited = await t.call(knowledgeCitationOp, { turnId: turn.id, index: at + 1 });
      expect(cited.status).toBe(200);
      expect(cited.body).toMatchObject({
        type: CitationType.Design,
        designId: design.id,
        state: DesignCitationState.Current,
      });
    },
    TURN_TIMEOUT_MS,
  );

  it('回答带有效引用，且引用指向 median 的实现', async () => {
    const ended = waitForEvent(
      t.app.events,
      ServerEventType.AttemptUpdated,
      (d) => d.attempt.kind === AttemptKind.Research && d.attempt.endedAt !== null,
      TURN_TIMEOUT_MS,
    );
    const { body: asked0 } = await t.call(askKnowledgeOp, {
      projectId,
      question: '本次评审的代号是 MED-417。median 函数是怎样排序的？用的是哪种比较方式？',
      sources: { code: true, docs: true, database: false, web: false },
    });
    await ended;
    const { body: conversation } = await t.call(getKnowledgeOp, { id: asked0.id });
    const turn = conversation.turns[0];
    if (turn === undefined) throw new Error('no turn');

    const transcript = join(t.dataDir, 'runs', 'knowledge', `${turn.attempt.id}.jsonl`);
    const entries: TranscriptEntry[] = (await readFile(transcript, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const tools = entries.flatMap((e) => (e.kind === 'tool_call' ? [e.data.tool] : []));
    const submits = entries.filter((e) => e.kind === 'tool_result' && e.data.tool.endsWith('submit_answer'));
    // The answer was written as text before it was submitted: the draft the page streams (18 §5.5).
    // The JSONL repeats a streaming part at each flush; the page shows its last text where it started (10 §3).
    const parts = new Map<string, number>();
    const merged: TranscriptEntry[] = [];
    for (const entry of entries) {
      const at = 'partId' in entry ? parts.get(entry.partId) : undefined;
      if (at !== undefined) merged[at] = entry;
      else {
        if ('partId' in entry) parts.set(entry.partId, merged.length);
        merged.push(entry);
      }
    }
    const submitAt = merged.findIndex((e) => e.kind === 'tool_call' && e.data.tool.endsWith('submit_answer'));
    const draft = answerDraft(merged.slice(0, submitAt === -1 ? merged.length : submitAt));
    await mkdir(new URL('reports', import.meta.url), { recursive: true });
    const report = new URL(`reports/knowledge-${new Date().toISOString().replaceAll(':', '-')}.json`, import.meta.url);
    await writeFile(
      report,
      JSON.stringify(
        {
          model: TEST_MODEL,
          status: turn.status,
          error: turn.attempt.error,
          nudges: turn.attempt.nudges,
          seconds: turn.attempt.endedAt === null ? null : (turn.attempt.endedAt - turn.attempt.startedAt) / 1000,
          submitAnswer: submits.map((e) => (e.kind === 'tool_result' ? e.data.status : '')),
          tools,
          asked,
          draft,
          answer: turn.answer,
          citations: turn.citations,
        },
        null,
        2,
      ),
    );

    expect(turn.attempt.error).toBeNull();
    expect(turn.status).toBe(KnowledgeTurnStatus.Answered);
    expect(draft?.length ?? 0).toBeGreaterThan(0);
    const files = turn.citations.flatMap((c) => (c.type === CitationType.File ? [c] : []));
    expect(files.length).toBeGreaterThan(0);
    const median = files.filter(
      (c) => c.path === 'src/stats.ts' && c.startLine <= MEDIAN_LINES.last && c.endLine >= MEDIAN_LINES.first,
    );
    expect(median.length).toBeGreaterThan(0);
    // 交接和再次打开都走与页面一致的操作。追问只给指代，让真实模型从原问答取回约束。
    const source = { kind: 'knowledge' as const, id: conversation.id, turnId: turn.id, citation: 1 };
    const ready = waitForEvent(
      t.app.events,
      ServerEventType.AssistantUpdated,
      (c) =>
        c.sources?.some((b) => b.source.id === conversation.id) === true && !c.busy && c.usage.latest?.endedAt != null,
      TURN_TIMEOUT_MS,
    );
    const first = await t.call(openAssistantSourceOp, { source });
    const firstTurn = (await ready).usage.latest;
    expect(firstTurn?.status).toBe('completed');
    const again = await t.call(openAssistantSourceOp, { source });
    expect(again.body.id).toBe(first.body.id);
    const from = t.app.services.assistant.history(first.body.id).lastSeq;
    const answered = waitForEvent(
      t.app.events,
      ServerEventType.AssistantUpdated,
      (c) => c.id === first.body.id && !c.busy && c.usage.latest?.source === 'user' && c.usage.latest.endedAt !== null,
      TURN_TIMEOUT_MS,
    );
    const sent = await t.call(sendAssistantMessageOp, {
      id: first.body.id,
      text: '刚才那段问答里，我给这次评审起的代号是什么？只回复代号。',
      context: { page: 'home', params: {} },
    });
    expect(sent.status).toBe(200);
    const nextTurn = (await answered).usage.latest;
    expect(nextTurn?.status).toBe('completed');
    // OpenCode 的 idle 和最后一段文字经各自的事件写入。
    await vi.waitFor(
      async () => {
        const response = await t.request({
          method: 'GET',
          url: `/assistant/conversations/${first.body.id}/transcript?afterSeq=${from}`,
        });
        const reply = response
          .json<TranscriptPage>()
          .entries.flatMap((e) => (e.kind === 'text' ? [e.data.text] : []))
          .join('');
        expect(reply).toContain('MED-417');
      },
      { timeout: 10000 },
    );
    // Every citation opens: the backend checked it on submit and reads it again here.
    for (let index = 1; index <= turn.citations.length; index++) {
      expect((await t.call(knowledgeCitationOp, { turnId: turn.id, index })).status).toBe(200);
    }
  });

  it(
    '三个检出有同名文件时，答案、保存的引用和打开的原文都来自选定的工作区',
    async () => {
      const { project, main, a, b } = await threeCheckouts(t);
      const roots = [main, a, b];
      const code = () => randomBytes(8).toString('hex');
      const local = code();
      const other = code();
      const target = code();
      const line = (value: string) => `receipt_code = ${value}`;
      await Promise.all([
        main.write('marker.txt', `${line(local)}\n`),
        a.write('marker.txt', `${line(other)}\n`),
        b.write('marker.txt', `${line(target)}\n`),
      ]);
      const snapshot = () => Promise.all(roots.map((root) => root.snapshot()));
      const before = await snapshot();
      const ended = waitForEvent(
        t.app.events,
        ServerEventType.AttemptUpdated,
        (event) => event.attempt.kind === AttemptKind.Research && event.attempt.endedAt !== null,
        TURN_TIMEOUT_MS,
      );
      const start = await t.call(askKnowledgeOp, {
        projectId: project.id,
        workspaceId: b.workspace.id,
        question: '只看当前目录 marker.txt，报告 receipt_code 原值，引用该文件第 1 行。请直接提交答案。',
        sources: { code: false, docs: true, database: false, web: false, design: false },
      });
      expect(start.status).toBe(201);
      await ended;
      const { body } = await t.call(getKnowledgeOp, { id: start.body.id });
      expect(body.workspaceId).toBe(b.workspace.id);
      expect(body.project.repoPath).toBe(b.directory);
      const turn = body.turns[0];
      if (!turn) throw new Error('Missing workspace knowledge turn');
      expect(turn.codeLocation).toEqual({ head: b.initial.head, branch: b.initial.branch });
      expect(turn.status).toBe(KnowledgeTurnStatus.Answered);
      expect(turn.answer).toContain(target);
      expect(turn.answer).not.toContain(other);
      expect(turn.answer).not.toContain(local);
      const at = turn.citations.findIndex((c) => c.type === CitationType.File && c.path === 'marker.txt');
      expect(at).toBeGreaterThanOrEqual(0);
      expect(turn.citations[at]).toMatchObject({ source: 'docs', startLine: 1, endLine: 1, excerpt: line(target) });
      const cited = await t.call(knowledgeCitationOp, { turnId: turn.id, index: at + 1 });
      expect(cited.status).toBe(200);
      expect(cited.body).toMatchObject({
        type: CitationType.File,
        path: 'marker.txt',
        firstLine: 1,
        lines: expect.arrayContaining([line(target)]),
        changed: false,
      });
      expect(await snapshot()).toEqual(before);
    },
    TURN_TIMEOUT_MS,
  );
});
