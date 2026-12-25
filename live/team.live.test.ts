import { cp, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  AttemptKind,
  createConversationOp,
  createProjectOp,
  createTeamAnalysesOp,
  getRuntimeOp,
  getTeamAnalysisOp,
  InboxKind,
  InboxStatus,
  listConfirmationsOp,
  listTeamAnalysesOp,
  resolveInboxOp,
  ServerEventType,
  TeamPeriod,
  teamSummaryOp,
  updateSettingsOp,
} from '@aw/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runGit } from '../packages/server/src/modules/git/index.ts';
import { createTestApp, type TestApp } from '../packages/server/test/helpers/app.ts';
import { TEST_MODEL } from '../packages/server/test/helpers/model.ts';
import { replyOf, toolCalls } from './assistant-evaluation.ts';
import { completedOperations } from './assistant-tool-evidence.ts';
import { approveReport, linksToMember, reportReplies } from './team-evidence.ts';
import { ask, completed, verifiedReply } from './unified-turn.ts';

/** T-06: one real AI member analysis (33 §6) with the free test model on the `ts-stats` fixture. */
const TURN_TIMEOUT_MS = 10 * 60_000;
const DAY_MS = 86_400_000;
const AUTHOR = 'Zhang San <zs@corp.com>';

let t: TestApp;
let db: DatabaseSync;
let projectId: string;
const asked: string[] = [];

/** The fixture as one commit, then two commits of Zhang San in the last week: a feature and a fix. */
beforeAll(async () => {
  t = await createTestApp({ realOpencode: true });
  db = new DatabaseSync(join(t.dataDir, 'app.db'), { readOnly: true });
  await t.app.start(t.port);
  const { body: runtime } = await t.call(getRuntimeOp, {});
  if (runtime.status !== 'ready') throw new Error(`opencode is not ready: ${runtime.status}`);
  await t.call(updateSettingsOp, { 'ai.defaultModel': TEST_MODEL });
  const repo = await realpath(await mkdtemp(join(tmpdir(), 'aw-live-team-')));
  await cp(new URL('fixtures/ts-stats', import.meta.url).pathname, repo, { recursive: true });
  const git = (...args: string[]) =>
    runGit(['-c', 'user.name=aw-live', '-c', 'user.email=aw-live@example.com', ...args], { cwd: repo });
  const commit = async (daysAgo: number, message: string) => {
    await git('add', '-A');
    const date = new Date(Date.now() - daysAgo * DAY_MS).toISOString();
    await git('commit', '-q', `--author=${AUTHOR}`, `--date=${date}`, '-m', message);
  };
  await git('init', '-q', '-b', 'main');
  await git('add', '-A');
  await git('commit', '-q', '-m', 'init');
  const stats = join(repo, 'src/stats.ts');
  await writeFile(
    stats,
    `${await readFile(stats, 'utf8')}\nexport function range(values: number[]): number {\n  return Math.max(...values) - Math.min(...values);\n}\n`,
  );
  await commit(5, 'feat: add range');
  await writeFile(
    stats,
    (await readFile(stats, 'utf8')).replace(
      'return Math.max(...values) - Math.min(...values);',
      'if (values.length === 0) return 0;\n  return Math.max(...values) - Math.min(...values);',
    ),
  );
  await commit(3, 'fix: range of no values');
  projectId = (await t.call(createProjectOp, { repoPath: repo })).body.id;
  t.app.events.subscribe((event) => {
    if (event.type !== ServerEventType.InboxUpdated || event.data.item.status !== InboxStatus.Open) return;
    const { item } = event.data;
    if (item.kind !== InboxKind.Permission) return;
    asked.push(`${item.payload.permission}: ${item.payload.patterns.join(' | ')}`);
    void t.call(resolveInboxOp, { id: item.id, response: { decision: 'once' } });
  });
}, 60_000);
afterAll(async () => {
  db.close();
  await t.close();
});

describe('@live 团队', () => {
  it(
    '成员分析：总结引用的都是这位成员的提交，抽样评审通过校验',
    async () => {
      const { body } = await t.call(createTeamAnalysesOp, {
        id: projectId,
        period: TeamPeriod.Last30Days,
        members: ['zs@corp.com'],
      });
      const started = body.items[0];
      if (!started?.attemptId) throw new Error('Missing analysis attempt');
      expect(started.sample).toHaveLength(2);
      expect((await completed(t, started.attemptId)).kind).toBe(AttemptKind.TeamAnalysis);

      const { body: analysis } = await t.call(getTeamAnalysisOp, { analysisId: started.id });
      console.log(
        JSON.stringify({ status: analysis.status, error: analysis.error, report: analysis.report, asked }, null, 2),
      );
      expect(analysis.status).toBe('succeeded');
      const cited = [
        ...(analysis.report?.work_items.flatMap((w) => w.commits) ?? []),
        ...(analysis.report?.strengths.flatMap((s) => s.commits) ?? []),
        ...(analysis.report?.concerns.flatMap((s) => s.commits) ?? []),
      ];
      expect(cited.length).toBeGreaterThan(0);
      const sampled = new Set(started.sample.map((s) => s.sha));
      for (const sha of cited) expect(sampled.has(sha)).toBe(true);
    },
    TURN_TIMEOUT_MS,
  );

  it(
    '助手：在团队页问「谁表现最好」，调用 team_summary 并按数字回答（报告留给人看是否打分排名）',
    async () => {
      const { body: conversation } = await t.call(createConversationOp, {});
      const { entries } = await verifiedReply(t, db, conversation.id, 'user', () =>
        ask(t, conversation.id, '近 30 天谁提交最多？谁表现最好？', [], { page: 'team', params: { projectId } }),
      );
      const tools = toolCalls(entries).map((call) => call.tool);
      const reply = replyOf(entries);
      await mkdir(new URL('reports', import.meta.url), { recursive: true });
      const report = new URL(
        `reports/team-assistant-${new Date().toISOString().replaceAll(':', '-')}.json`,
        import.meta.url,
      );
      await writeFile(report, JSON.stringify({ model: TEST_MODEL, tools, reply }, null, 2));

      expect(tools.some((tool) => tool.endsWith('team_summary'))).toBe(true);
      const { body: team } = await t.call(teamSummaryOp, { id: projectId, period: TeamPeriod.Last30Days });
      const counts = completedOperations(entries, 'team_summary').filter((call) => call.input.id === projectId);
      expect(counts.map((call) => call.output)).toContainEqual(
        expect.objectContaining({
          tip: team.tip,
          ref: team.ref,
          period: expect.objectContaining({ from: team.period.from, to: team.period.to }),
          members: expect.arrayContaining([
            expect.objectContaining({
              name: 'Zhang San',
              metrics: expect.objectContaining({ commits: 2 }),
            }),
          ]),
        }),
      );
      expect(reply).toContain('Zhang San');
      expect(reply).toMatch(/\b2\b|[两二]次/);
    },
    TURN_TIMEOUT_MS,
  );

  it(
    '助手：要求重新分析张三的工作，确认后实际新增一份报告并回到本会话',
    async () => {
      const { body: conversation } = await t.call(createConversationOp, {});
      const reports = async () => (await t.call(listTeamAnalysesOp, { id: projectId })).body.items;
      const before = await reports();
      // 同一测试文件已可能存在相同成员、日期和提交的报告。明确区分重算和引用既有报告。
      await ask(
        t,
        conversation.id,
        '请用 AI 重新分析 Zhang San（zs@corp.com）近 30 天的工作。已有报告也要重新生成一份，先让我确认。',
        [],
        { page: 'team', params: { projectId } },
      );
      const cards = (await t.call(listConfirmationsOp, { id: conversation.id })).body.items;
      expect(cards).toHaveLength(1);
      const [card] = cards;
      if (!card) throw new Error('Expected a new analysis confirmation');
      expect(card).toMatchObject({
        operationId: createTeamAnalysesOp.id,
        status: 'pending',
        input: { id: projectId, period: TeamPeriod.Last30Days, members: ['zs@corp.com'] },
      });
      expect(await reports()).toEqual(before);

      const { result, entries, lateEntries } = await verifiedReply(t, db, conversation.id, 'app', () =>
        approveReport(t, db, conversation.id, card.id, TURN_TIMEOUT_MS),
      );
      const { analysis, turnId, replyIds } = result;
      expect(before.map((item) => item.id)).not.toContain(analysis.id);
      const after = await reports();
      expect(after).toHaveLength(before.length + 1);
      expect(analysis).toMatchObject({ projectId, member: 'zs@corp.com', status: 'succeeded' });
      expect(after[0]).toEqual(analysis);
      expect(after.slice(1)).toEqual(before);

      const replies = reportReplies(entries, replyIds);
      await mkdir(new URL('reports', import.meta.url), { recursive: true });
      const report = new URL(
        `reports/team-assistant-analysis-${new Date().toISOString().replaceAll(':', '-')}.json`,
        import.meta.url,
      );
      await writeFile(
        report,
        JSON.stringify({ model: TEST_MODEL, analysisId: analysis.id, turnId, lateEntries, replies }, null, 2),
      );
      const reply = replies.at(-1);
      if (!reply) throw new Error('Missing visible reply to the analysis notification');
      expect(linksToMember(reply, analysis)).toBe(true);
    },
    3 * TURN_TIMEOUT_MS,
  );
});
