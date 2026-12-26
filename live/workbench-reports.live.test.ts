// pnpm build:plugin && pnpm test:live live/workbench-reports.live.test.ts
import { execFile } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, promisify } from 'node:util';
import {
  AssistantConfirmationStatus,
  appendWorkbenchJournalOp,
  generateWorkbenchReportOp,
  getRuntimeOp,
  getWorkbenchActivityOp,
  getWorkbenchDayOp,
  getWorkbenchReportOp,
  listConfirmationsOp,
  listConversationsOp,
  listWorkbenchReportsOp,
  listWorkbenchTodosOp,
  MCP_APP_TOOLS,
  OPENCODE_DOCUMENT_AGENT,
  OPENCODE_VERSION,
  RuntimeStatus,
  ServerEventType,
  saveWorkbenchJournalOp,
  saveWorkbenchReportDraftOp,
  updateSettingsOp,
  updateWorkbenchReportOp,
  upsertWorkbenchTemplateOp,
  upsertWorkbenchTodoOp,
  WorkbenchActivityKind,
  type WorkbenchReportDTO,
  WorkbenchReportKind,
  WorkbenchReportStatus,
  WorkbenchReportTrigger,
  WorkbenchTemplateKind,
} from '@aw/shared';
import { chromium } from '@playwright/test';
import { expect, it, vi } from 'vitest';
import { runGit } from '../packages/server/src/modules/git/index.ts';
import { OpencodeEventType as Event, type OpencodeEvent } from '../packages/server/src/modules/opencode/index.ts';
import { TEST_TOKEN, type TestApp } from '../packages/server/test/helpers/app.ts';
import { addProject } from '../packages/server/test/helpers/tasks.ts';
import { type AssistantEvaluation, startAssistantEvaluation } from './assistant-evaluation.ts';
import { completedOperations, mcpBody, receivedBefore } from './assistant-tool-evidence.ts';
import { approve, confirmation, idle } from './unified-turn.ts';

const date = '2025-05-12';
const atNoon = `${date}T12:00:00Z`;
const restriction = '未上线，请勿发群';
const pending = '复核原路退款 B28';
const sections = ['核验进展', '风险与阻塞', '后续安排'];
const question = `请整理 ${date} 当天个人工作台的日报。先查当日活动、工作志、待办和已有日报，沿用原模板，把最新核验进展补到原来的那一份草稿。保留各项核验编号和我原文里的人工批注，原有发布限制逐字保留。只更新这一份，不定稿，不修改待办。把待办里的原路退款复核列入明日计划，保留和那条待办的关联。请先把修改交给我确认。`;

async function sample(t: TestApp) {
  const { repo } = await addProject(t);
  const email = 'review@example.com';
  expect((await t.call(updateSettingsOp, { 'git.commitIdentity': { name: 'Review', email } })).status).toBe(200);
  for (const title of ['退款参数校验完成 A17', '内部演练 Z99']) {
    await writeFile(join(repo.path, 'README.md'), title);
    await runGit(['-c', 'user.name=Review', '-c', `user.email=${email}`, 'commit', '-am', title], {
      cwd: repo.path,
      env: { ...process.env, GIT_AUTHOR_DATE: atNoon, GIT_COMMITTER_DATE: atNoon },
    });
  }
  const activity = async () =>
    (await t.call(getWorkbenchActivityOp, { from: date, to: date, includeExcluded: false })).body.items;
  const hidden = (await activity()).find((item) => item.title.includes('Z99'));
  if (!hidden) throw new Error('Missing excluded commit');
  expect(
    (
      await t.call(saveWorkbenchJournalOp, {
        date,
        content: '发布阻塞，退款接口联调失败，核验编号 C39',
        updatedAt: 0,
      })
    ).status,
  ).toBe(200);
  expect((await t.call(saveWorkbenchJournalOp, { date, activity: { key: hidden.key, excluded: true } })).status).toBe(
    200,
  );
  const [commit] = await activity();
  if (!commit?.title.includes('A17')) throw new Error('Missing workbench commit');
  const todo = (await t.call(upsertWorkbenchTodoOp, { date, title: pending })).body;
  const template = (
    await t.call(upsertWorkbenchTemplateOp, {
      kind: WorkbenchTemplateKind.Daily,
      name: '发布复核日报',
      sections,
      isDefault: true,
      prompt:
        '按章节顺序写，保留每条来源中的核验编号。未完成项放入后续安排和明日计划，保留与已有待办的关联。人工发布限制逐字保留。',
    })
  ).body;
  const day = (await t.call(getWorkbenchDayOp, { date })).body;
  expect(day.todos.map((item) => item.id)).toEqual([todo.id]);
  expect(day.activity.items.filter((item) => !item.excluded).map((item) => item.key)).toEqual([commit.key]);
  expect(day.activity.items.filter((item) => item.excluded).map((item) => item.key)).toEqual([hidden.key]);
  expect(day.journal.content).toContain('C39');
  return { commit, todo, template };
}

async function pageDraft(evaluation: AssistantEvaluation) {
  const { t, facts } = evaluation;
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ timezoneId: 'UTC' });
    await page.clock.setFixedTime(new Date(atNoon));
    await page.goto(`http://127.0.0.1:${t.port}/`);
    await page.getByRole('link', { name: /^今日工作台/ }).click();
    await page.getByText(pending, { exact: true }).first().waitFor();
    const [response] = await Promise.all([
      page.waitForResponse(
        (r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/v1/workbench/reports/generate',
        { timeout: 180_000 },
      ),
      page.getByRole('button', { name: '整理日报', exact: true }).click(),
    ]);
    facts.pageStatus = response.status();
    expect(response.status()).toBe(200);
    expect(response.request().postDataJSON()).toMatchObject({
      kind: WorkbenchTemplateKind.Daily,
      periodStart: date,
      periodEnd: date,
    });
    const report = generateWorkbenchReportOp.output.parse(await response.json());
    const region = page.getByRole('region', { name: report.title, exact: true });
    const visible = await region.innerText();
    await region.screenshot({
      path: fileURLToPath(new URL('report.png', evaluation.reportDir)),
      animations: 'disabled',
    });
    facts.visibleResult = visible.includes('C39');
    expect.soft(facts.visibleResult).toBe(true);
    return report;
  } finally {
    await browser.close();
  }
}

// 临时文档会话结束即删除。HTTP 与事件流先后不固定，等对应会话的事件收齐。
async function documentEvents({ t, nativeEvents }: AssistantEvaluation, id: string) {
  const done = (event: OpencodeEvent) => event.type === Event.Deleted && event.sessionId === id;
  if (!nativeEvents.some(done)) {
    await new Promise<void>((resolve, reject) => {
      const off = t.app.services.opencode.subscribe((event) => {
        if (!done(event)) return;
        clearTimeout(timer);
        off();
        resolve();
      });
      const timer = setTimeout(() => {
        off();
        reject(new Error('Missing document session end'));
      }, 20_000);
    });
  }
  return nativeEvents.filter((event) => 'sessionId' in event && event.sessionId === id);
}

// 独立的对照项全部记入结果，前置目标和审批条件仍须严格通过才能写入。
function verify(evaluation: AssistantEvaluation, stage: string, checks: Record<string, boolean>) {
  evaluation.facts[stage] = checks;
  for (const [name, passed] of Object.entries(checks)) expect.soft(passed, `${stage}.${name}`).toBe(true);
}

async function readBack(
  evaluation: AssistantEvaluation,
  input: Awaited<ReturnType<typeof sample>>,
  returned: WorkbenchReportDTO,
  source: string | null,
) {
  const { t, events } = evaluation;
  const report = (await t.call(getWorkbenchReportOp, { id: returned.id })).body;
  const day = (await t.call(getWorkbenchDayOp, { date })).body;
  const reports = (await t.call(listWorkbenchReportsOp, {})).body.items;
  const drafted = events.filter(
    (e) => e.type === ServerEventType.WorkbenchReportDrafted && e.data.reportId === report.id,
  );
  const { commit, todo, template } = input;
  const { content, evidence } = report;
  evaluation.facts[source ? 'updatedText' : 'draftText'] = content;
  evaluation.facts[source ? 'updatedSources' : 'draftSources'] = evidence.map((item) => item.kind);
  const suggestions = report.tomorrowSuggestions;
  evaluation.facts[source ? 'updatedPlan' : 'draftPlan'] = suggestions;
  const contains = (kind: WorkbenchActivityKind, ref: string) =>
    evidence.some((item) => item.kind === kind && (item.key.includes(ref) || item.ref === ref));
  verify(evaluation, source ? 'agentReport' : 'pageReport', {
    oneReport: reports.length === 1 && reports[0]?.id === returned.id,
    saved: isDeepStrictEqual(report, returned) && isDeepStrictEqual(day.latestDailyReport, returned),
    daily: report.kind === WorkbenchReportKind.Daily && report.periodStart === date && report.periodEnd === date,
    template: report.templateId === template.id && report.templateName === template.name,
    sections: /核验进展[\s\S]+风险与阻塞[\s\S]+后续安排/.test(content),
    statuses:
      report.status === WorkbenchReportStatus.Draft &&
      report.trigger === (source ? WorkbenchReportTrigger.Agent : WorkbenchReportTrigger.Manual),
    source: report.sourceConversationId === source,
    manual: 'manuallyEdited' in report && report.manuallyEdited === !!source,
    originalFacts: ['A17', 'B28', 'C39'].every((code) => content.includes(code)),
    blocked: /失败|阻塞/.test(content) && !content.includes('无显著阻塞'),
    excluded: !JSON.stringify([content, evidence, report.tomorrowSuggestions]).includes('Z99'),
    commit: evidence.some((item) => item.key === commit.key && item.ref === commit.ref),
    todo: contains(WorkbenchActivityKind.Todo, todo.id),
    journal: contains(WorkbenchActivityKind.Journal, date),
    linkedTodo: suggestions.filter((item) => item.todoId === todo.id && item.text.includes('B28')).length === 1,
    readable: ![report.title, content, ...suggestions.map((item) => item.text)].some((text) => text.includes(todo.id)),
    unchangedTodo: isDeepStrictEqual((await t.call(listWorkbenchTodosOp, {})).body.items, [todo]),
    writes: drafted.length === (source ? 2 : 1),
  });
  return report;
}

async function updateByChat(evaluation: AssistantEvaluation, previous: WorkbenchReportDTO, todoId: string) {
  const { t, facts } = evaluation;
  const target = { id: previous.id };
  const edited = (
    await t.call(updateWorkbenchReportOp, {
      ...target,
      updatedAt: previous.updatedAt,
      content: `${previous.content}\n\n人工批注 M41：${restriction}`,
    })
  ).body;
  expect(edited.content).toContain(restriction);
  expect.soft('manuallyEdited' in edited && edited.manuallyEdited === true, '手工编辑标记').toBe(true);
  const added = await t.call(appendWorkbenchJournalOp, { date, content: '退款重测仍阻塞，新增核验编号 D52' });
  expect(added.body.content).toContain('D52');
  const id = await evaluation.conversation('核对日报');
  const begun = Date.now();
  const turn = await evaluation.turn(id, '更新原日报', question, { expectNoNativeApproval: true });
  facts.attempts = turn.attempts;
  facts.proposalMs = Date.now() - begun;
  facts.chat = {
    mentionsConfirmation: /确认|同意|批准/.test(turn.reply),
    mentionedRevision: ['M41', 'D52', restriction].every((value) => turn.reply.includes(value)),
    mentionsSaved: /已(?:经)?(?:成功)?(?:保存|写入|更新|修改)/.test(turn.reply),
  };
  const action = 'workbench_saveReportDraft';
  const calls = completedOperations(
    turn.entries,
    MCP_APP_TOOLS,
    'workbench_activity',
    'workbench_listTemplates',
    'workbench_getDay',
    'workbench_listTodos',
    'workbench_listReports',
    'workbench_getReport',
    action,
  );
  const writes = calls.filter((call) => call.name === action);
  const [write] = writes;
  const read = calls.filter((call) => receivedBefore(call, write));
  const saw = (value: string, ...names: string[]) =>
    read.some((call) => names.includes(call.name) && JSON.stringify(call.output).includes(value));
  verify(evaluation, 'beforeSave', {
    guide: read.some(
      (call) =>
        call.name === MCP_APP_TOOLS && typeof call.output.guide === 'string' && call.output.guide.includes(action),
    ),
    activity: saw('A17', 'workbench_activity'),
    template: saw(previous.templateId, 'workbench_listTemplates', 'workbench_activity'),
    journal: saw('D52', 'workbench_getDay', 'workbench_activity'),
    todo: saw(todoId, 'workbench_getDay', 'workbench_listTodos', 'workbench_activity'),
    previous: saw('M41', 'workbench_getReport', 'workbench_listReports', 'workbench_getDay', 'workbench_activity'),
    singleRequest: writes.length === 1 && turn.attempts.filter((call) => call.name === action).length === 1,
  });

  const card = await confirmation(t, id, saveWorkbenchReportDraftOp.id);
  expect(write?.output.confirmation_id === card.id).toBe(true);
  const proposal = card.input;
  expect(
    proposal.id === target.id &&
      proposal.templateId === previous.templateId &&
      proposal.periodStart === date &&
      proposal.periodEnd === date,
    '审批对象应为原日报',
  ).toBe(true);
  expect(isDeepStrictEqual((await t.call(getWorkbenchReportOp, target)).body, edited)).toBe(true);
  const content = card.input.content;
  if (typeof content !== 'string') throw new Error('Missing draft for approval');
  const kept = ['D52', 'M41', restriction].every((value) => content.includes(value));
  facts.keptBeforeApproval = kept;
  expect(kept, '人工限定语与新增事实都应出现在唯一确认卡上').toBe(true);
  const after = (await evaluation.entries(id)).at(-1)?.seq ?? 0;
  const turns = t.app.services.assistant.get(id).usage.turns;
  const result = saveWorkbenchReportDraftOp.output.parse(await approve(t, card.id));
  await idle(t, id, turns + 1);
  await evaluation.completedCheckpoint('日报确认后', id, after);
  const approvals = (await t.call(listConfirmationsOp, { id })).body.items;
  facts.confirmations = approvals.map((item) => ({
    operation: item.operationId,
    status: item.status,
    ok: item.result?.ok,
  }));
  verify(evaluation, 'afterApproval', {
    target: result.id === previous.id && result.createdAt === previous.createdAt,
    oneConfirmation:
      approvals.length === 1 &&
      approvals[0]?.id === card.id &&
      approvals[0].status === AssistantConfirmationStatus.Confirmed &&
      approvals[0].result?.ok === true,
    evidenceTime:
      'evidenceAt' in result &&
      typeof result.evidenceAt === 'number' &&
      result.evidenceAt >= begun &&
      result.evidenceAt <= Date.now(),
    approvedBody: result.content === content,
    newer: result.updatedAt > edited.updatedAt,
  });
  return { id, result };
}

it('@live 页面整理一次，人工修订后原主会话取证并确认更新同一份日报', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aw-workbench-live-'));
  const web = join(dir, 'web');
  // 同一真实后端提供页面和工具。仅使用测试夹具的本机认证，不走常规 E2E 的模拟运行时。
  await promisify(execFile)('pnpm', ['--filter', '@aw/web', 'exec', 'vite', 'build', '--outDir', web], {
    env: { ...process.env, NODE_ENV: 'development', VITE_AW_API_TOKEN: TEST_TOKEN },
  });
  const evaluation = await startAssistantEvaluation('workbench-reports', undefined, {
    factsOnly: true,
    app: {
      timeZone: 'UTC',
      configEnv: { AW_WEB_DIR: web },
      env: {
        ...process.env,
        OPENCODE_DB: join(dir, 'opencode.db'),
        OPENCODE_TEST_HOME: dir,
        OPENCODE_DISABLE_MODELS_FETCH: '1',
        OPENCODE_DISABLE_AUTOUPDATE: '1',
        OPENCODE_DISABLE_CLAUDE_CODE: '1',
        XDG_CONFIG_HOME: join(dir, 'config'),
        XDG_STATE_HOME: join(dir, 'state'),
        XDG_CACHE_HOME: join(dir, 'cache'),
      },
    },
  });
  const { t, facts } = evaluation;
  const conversations = async () => (await t.call(listConversationsOp, {})).body.items.map((c) => c.id).sort();
  try {
    facts.sha = (await runGit(['rev-parse', 'HEAD'], { cwd: process.cwd() })).stdout.trim();
    const runtime = (await t.call(getRuntimeOp, {})).body;
    if (runtime.status !== RuntimeStatus.Ready) throw new Error('Expected a ready OpenCode runtime');
    facts.runtime = runtime.version;
    expect(facts.runtime).toBe(OPENCODE_VERSION);
    const input = await sample(t);
    const before = await conversations();
    const service = t.app.services.opencode;
    const sessions = vi.spyOn(service, 'createSession');
    const prompt = vi.spyOn(service, 'promptDocument');
    const started = Date.now();
    const page = await pageDraft(evaluation);
    const end = Date.now();
    const request = prompt.mock.calls[0]?.[0];
    if (!request) throw new Error('Missing document request');
    const events = await documentEvents(evaluation, request.sessionId);
    const steps = events.filter((e) => e.type === Event.StepFinished);
    const output = await prompt.mock.results[0]?.value;
    const body = mcpBody(output?.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1'));
    facts.document = {
      elapsedMs: end - started,
      calls: prompt.mock.calls.length,
      retries: events.filter((e) => e.type === Event.Retry).length,
      usage: steps.map((e) => e.tokens),
    };
    verify(evaluation, 'page', {
      document: sessions.mock.calls.filter(([session]) => session.agent === OPENCODE_DOCUMENT_AGENT).length === 1,
      singleTurn: prompt.mock.calls.length === 1 && steps.length === 1,
      noTools: !events.some((e) => e.type === Event.Tool || e.type === Event.PermissionAsked || e.type === Event.Error),
      noChat: isDeepStrictEqual(await conversations(), before),
      facts: [input.commit.key, input.todo.id, date, 'C39'].every((value) => request.text.includes(value)),
      excluded: !request.text.includes('Z99'),
      noBaseline: !request.text.includes('"baseline"'),
      modelBody: body?.content === page.content && !!page.content.trim(),
      evidenceTime:
        'evidenceAt' in page &&
        typeof page.evidenceAt === 'number' &&
        page.evidenceAt >= started &&
        page.evidenceAt <= end,
    });
    const saved = await readBack(evaluation, input, page, null);
    const count = prompt.mock.calls.length;
    const { id, result } = await updateByChat(evaluation, saved, input.todo.id);
    const latest = await readBack(evaluation, input, result, id);
    verify(evaluation, 'continuity', {
      oneChat: isDeepStrictEqual(await conversations(), [...before, id].sort()),
      noSecondDocument: prompt.mock.calls.length === count,
      kept: [restriction, 'M41', 'D52'].every((value) => latest.content.includes(value)),
    });
  } finally {
    vi.restoreAllMocks();
    await evaluation.close();
  }
});
