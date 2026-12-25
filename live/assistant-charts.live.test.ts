import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type ChartSpec,
  createProjectOp,
  getConversationOp,
  listWorkflowsOp,
  MCP_ASSISTANT_TOOL_PREFIX,
  TeamPeriod,
  teamSummaryOp,
} from '@aw/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BuiltinWorkflowKey } from '../packages/builtin/src/workflows.ts';
import { runGit } from '../packages/server/src/modules/git/index.ts';
import { TEST_MODEL } from '../packages/server/test/helpers/model.ts';
import { followsBugfix } from './assistant-chart-evidence.ts';
import { type AssistantEvaluation, startAssistantEvaluation } from './assistant-evaluation.ts';
import { completedOperations, object, receivedBefore } from './assistant-tool-evidence.ts';
import { attemptedWrites } from './unified-usage.ts';

/** V-06: the assistant draws charts from real figures (35 §6) with the free test model. */
const DAY_MS = 86_400_000;
const PROJECT_NAME = '订单服务';
/** Commits per member in the last 30 days; the initial commit is older. */
const COMMITS = { 张三: 3, 李四: 2, 王五: 1 } as const;

let evaluation: AssistantEvaluation;
let projectId: string;
const reports: Record<string, unknown> = {};

beforeAll(async () => {
  evaluation = await startAssistantEvaluation('assistant-charts');
  const repo = await realpath(await mkdtemp(join(tmpdir(), 'aw-live-charts-')));
  const git = (...args: string[]) =>
    runGit(['-c', 'user.name=aw-live', '-c', 'user.email=aw-live@example.com', ...args], { cwd: repo });
  const commit = async (author: string, daysAgo: number, message: string) => {
    await writeFile(join(repo, `${message}.txt`), `${message}\n`);
    await git('add', '-A');
    const date = new Date(Date.now() - daysAgo * DAY_MS).toISOString();
    await git('commit', '-q', `--author=${author}`, `--date=${date}`, '-m', message);
  };
  await git('init', '-q', '-b', 'main');
  await commit('aw-live <aw-live@example.com>', 60, 'init');
  let day = 1;
  for (const [index, [name, count]] of Object.entries(COMMITS).entries()) {
    for (let i = 0; i < count; i++) await commit(`${name} <m${index}@corp.com>`, day++, `work-${index}-${i}`);
  }
  const project = await evaluation.t.call(createProjectOp, { repoPath: repo, name: PROJECT_NAME });
  expect(project.status).toBe(201);
  projectId = project.body.id;
}, 60_000);
afterAll(async () => {
  await mkdir(new URL('reports', import.meta.url), { recursive: true });
  const file = new URL(
    `reports/assistant-charts-${new Date().toISOString().replaceAll(':', '-')}.json`,
    import.meta.url,
  );
  await writeFile(file, JSON.stringify({ model: TEST_MODEL, ...reports }, null, 2));
  await evaluation.close();
});

/** One message in a new conversation; what the assistant called, drew and wrote. */
async function ask(label: string, text: string) {
  const id = await evaluation.conversation('chart');
  const turn = await evaluation.turn(id, 'chart', text, { expectNoNativeApproval: true });
  const entries = await evaluation.entries(id);
  const tools = entries.flatMap((e) =>
    e.kind === 'tool_call' ? [e.data.tool.replace(MCP_ASSISTANT_TOOL_PREFIX, '')] : [],
  );
  const failed = entries.flatMap((e) => (e.kind === 'tool_result' && e.data.status === 'error' ? [e.data] : []));
  const charts: ChartSpec[] = entries.flatMap((e) => (e.kind === 'chart' ? [e.data.chart] : []));
  const errors = entries.filter((e) => e.kind === 'error');
  const sources = completedOperations(turn.entries, 'team_summary', 'workflows_get');
  const shown = completedOperations(turn.entries, 'show_chart', 'show_flowchart');
  const unexpected = attemptedWrites('', [{ role: 'main', attempts: turn.attempts }]);
  const { body } = await evaluation.t.call(getConversationOp, { id });
  expect(body.pendingConfirmationIds).toEqual([]);
  const details = { tools, failed, charts, reply: turn.reply, errors, unexpected };
  // 原生消息号仅供本次核对使用。
  const receipt = ({ message, ...data }: (typeof shown)[number]) => data;
  reports[label] = { ...details, sources: sources.map(receipt), shown: shown.map(receipt) };
  return { ...details, sources, shown };
}

/** 业务读取的回执必须先于唯一一次制图。 */
function chartSource(result: Awaited<ReturnType<typeof ask>>, tool: 'show_chart' | 'show_flowchart') {
  expect(result.errors).toEqual([]);
  expect(result.unexpected).toEqual([]);
  expect(result.charts).toHaveLength(1);
  expect(result.tools.filter((t) => t === 'show_chart' || t === 'show_flowchart')).toEqual([tool]);
  expect(result.shown).toMatchObject([{ name: tool, output: { shown: true } }]);
  const [shown] = result.shown;
  if (!shown) throw new Error('Missing chart receipt');
  return result.sources.filter((s) => receivedBefore(s, shown));
}

describe('@live 助手画图', () => {
  it('成员提交数画成柱状图：先取团队统计，图中数字与提交历史一致', async () => {
    const result = await ask('teamBar', `统计项目「${PROJECT_NAME}」最近 30 天每个成员的提交数，画成柱状图。`);

    const sources = chartSource(result, 'show_chart');
    const { body: team } = await evaluation.t.call(teamSummaryOp, { id: projectId, period: TeamPeriod.Last30Days });
    const source = sources.find(
      (s) =>
        s.name === 'team_summary' &&
        s.input.id === projectId &&
        s.output.ref === team.ref &&
        object(s.output.period) &&
        s.output.period.from === team.period.from &&
        s.output.period.to === team.period.to,
    );
    expect(source?.output).toMatchObject({
      tip: team.tip,
      members: expect.arrayContaining(
        Object.entries(COMMITS).map(([name, commits]) =>
          expect.objectContaining({ name, metrics: expect.objectContaining({ commits }) }),
        ),
      ),
    });
    const bar = result.charts.find((c) => c.type === 'bar');
    if (bar === undefined || bar.type !== 'bar') throw new Error(`no bar chart: ${JSON.stringify(result.charts)}`);
    expect(bar.series).toHaveLength(1);
    expect(bar.categories).toHaveLength(Object.keys(COMMITS).length);
    const [series] = bar.series;
    for (const [name, count] of Object.entries(COMMITS)) {
      const index = bar.categories.findIndex((c) => c.includes(name));
      expect(index, name).toBeGreaterThanOrEqual(0);
      expect(series?.values[index], name).toBe(count);
    }
  });

  it('内置流程画成流程图', async () => {
    const result = await ask('workflowFlow', '把内置的「修 Bug」流程的步骤画成流程图。');

    const sources = chartSource(result, 'show_flowchart');
    const { body } = await evaluation.t.call(listWorkflowsOp, {});
    const bugfix = body.items.find((w) => w.key === BuiltinWorkflowKey.Bugfix);
    if (!bugfix) throw new Error('Missing built-in bugfix workflow');
    const source = sources.find((s) => s.name === 'workflows_get' && s.input.id === bugfix.id);
    expect(source?.output).toMatchObject({ id: bugfix.id, key: bugfix.key, version: bugfix.version });
    const flow = result.charts.find((c) => c.type === 'flow');
    if (flow === undefined || flow.type !== 'flow') throw new Error(`no flowchart: ${JSON.stringify(result.charts)}`);
    expect(followsBugfix(flow)).toBe(true);
  });
});
