import { strict as assert } from 'node:assert';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  type AssistantConversationDTO,
  type AssistantPageRef,
  AssistantTurnStatus,
  AttemptKind,
  AttemptStatus,
  getRuntimeOp,
  InboxKind,
  InboxStatus,
  listConversationsOp,
  listKnowledgeOp,
  listTasksOp,
  MCP_APP_TOOLS,
  MCP_TOOL_PREFIX,
  McpToolName,
  OPENCODE_VERSION,
  PermissionDecision,
  RuntimeStatus,
  replyAssistantPermissionOp,
  resolveInboxOp,
  ServerEventType,
  TranscriptEntryKind,
  updateSettingsOp,
} from '@aw/shared';
import { visibleAssistantMessages } from '../packages/server/src/modules/assistant/assistant.recovery-context.ts';
import { runGit } from '../packages/server/src/modules/git/index.ts';
import { createTestApp, type TestApp } from '../packages/server/test/helpers/app.ts';
import { TEST_MODEL } from '../packages/server/test/helpers/model.ts';
import { redirectTmpdir } from '../packages/server/test/helpers/temp.ts';
import { object, reconcile, toolLabel } from './assistant-tool-evidence.ts';
import { ask, settled, verifiedReply } from './unified-turn.ts';
import {
  calls,
  historyCalls,
  observedSteps,
  scoreRequests,
  specialistUsage,
  toolOutcome,
  totals,
  transcript,
  unexpectedWrites,
  usage,
} from './unified-usage.ts';

const reportDir = new URL(`reports/unified-${new Date().toISOString().replaceAll(':', '-')}/`, import.meta.url);

const executionTools = new Set<string>(Object.values(McpToolName));
export function specialistCall(name: string, state: Parameters<typeof toolOutcome>[0]) {
  const short = name.startsWith(MCP_TOOL_PREFIX) ? name.slice(MCP_TOOL_PREFIX.length) : name;
  return {
    tool: executionTools.has(short) ? short : toolLabel(name),
    ...toolOutcome(state),
    ...(short === McpToolName.SubmitFindings && state && 'input' in state && object(state.input)
      ? { hasComparison: Object.hasOwn(state.input, 'comparison') }
      : {}),
  };
}

const representative = new Set(['spawn', 'send', 'lookup', 'review', 'draft', 'slide']);

async function knowledgeIds(t: TestApp) {
  let page = (await t.call(listKnowledgeOp, {})).body;
  const ids = new Set(page.items.map((item) => item.id));
  while (page.nextCursor) {
    page = (await t.call(listKnowledgeOp, { cursor: page.nextCursor })).body;
    for (const item of page.items) ids.add(item.id);
  }
  return ids;
}

export async function caseEffects(t: TestApp, name: string, existingKnowledge: ReadonlySet<string>) {
  const knowledge = await knowledgeIds(t);
  const pendingWaits = t.app.services.assistant.timers.list().waits.length;
  return {
    knowledgeConversations: knowledge.size,
    pendingWaits,
    checks: {
      ...((representative.has(name) || name === 'spawn-recovery') && {
        noPendingWaits: pendingWaits === 0,
      }),
      ...(name === 'draft' && { noNewKnowledge: [...knowledge].every((id) => existingKnowledge.has(id)) }),
    },
  };
}

function observer(
  t: TestApp,
  name: string,
  history: Map<string, number>,
  existingTasks: Set<string>,
  existingKnowledge: ReadonlySet<string>,
) {
  let started = 0;
  const excluded: { from: number; to: number }[] = [];
  const omitted = (at: number) => excluded.reduce((sum, { from, to }) => sum + Math.max(0, Math.min(to, at) - from), 0);
  let compactions = 0;
  let seeding = false;
  // 六题之外的长对话已有独立手动压缩记录，不重复合计。
  const evidence = representative.has(name) ? observedSteps() : undefined;
  const stop = t.app.services.opencode.subscribe((event) => {
    if (event.type === 'compacted') compactions++;
    if (started && !seeding && event.type === 'step_finished') evidence?.record(event);
  });
  const attempts = new Set<string>();
  const fixtures = new Set<string>();
  const decisions = new Set<string>();
  const rejected = new Map<string, Promise<number>>();
  const specialistRejections = new Map<string, Promise<number>>();

  const unsubscribe = t.app.events.subscribe((event) => {
    if (event.type === ServerEventType.AttemptUpdated) {
      const { id } = event.data.attempt;
      if (!started || seeding) fixtures.add(id);
      else if (!fixtures.has(id)) attempts.add(id);
    }
    if (event.type === ServerEventType.AssistantConfirmation) decisions.add(event.data.id);
    // 专员走收件箱、主会话走原生授权。仅自动拒绝临时样本的额外权限，绝不自动批准命令。
    if (event.type === ServerEventType.InboxUpdated) {
      const { item } = event.data;
      if (
        item.kind === InboxKind.Permission &&
        item.status === InboxStatus.Open &&
        !specialistRejections.has(item.id)
      ) {
        specialistRejections.set(
          item.id,
          t
            .call(resolveInboxOp, { id: item.id, response: { decision: PermissionDecision.Reject } })
            .then(({ status }) => status),
        );
      }
    }
    if (event.type !== ServerEventType.AssistantUpdated) return;
    // 仅在核对业务卡片后批准明确目标。额外目录和命令权限一律拒绝，由模型自行恢复。
    for (const { permissionId } of event.data.pendingPermissions) {
      if (rejected.has(permissionId)) continue;
      rejected.set(
        permissionId,
        t
          .call(replyAssistantPermissionOp, {
            id: event.data.id,
            permissionId,
            reply: PermissionDecision.Reject,
          })
          .then(({ status }) => status),
      );
    }
  });
  let parent = '';
  const facts: Record<string, unknown> = {};
  const db = new DatabaseSync(join(t.dataDir, 'app.db'), { readOnly: true });
  const turns = db.prepare(
    'SELECT source, status, end_reason AS reason FROM assistant_turns WHERE conversation_id = ? ORDER BY id',
  );
  const native = db.prepare('SELECT opencode_session_id AS session FROM assistant_conversations WHERE id = ?');
  const auto = evidence && db.prepare("SELECT 1 FROM context_compactions WHERE trigger = 'auto' AND session_id = ?");
  let autoCompactions = 0;
  function readUsage(sessionId: string, directory: string) {
    // 即使错过了临时会话的步骤事件，已落库的自动压缩也意味着成本不完整。
    if (auto) autoCompactions += auto.all(sessionId).length;
    return usage(t, sessionId, directory, evidence);
  }
  async function assistantUsage(chat: AssistantConversationDTO) {
    const row = native.get(chat.id);
    const { sessionId, directory } = t.app.services.assistant.contextSource(chat.id);
    assert.ok(row && sessionId === row.session, 'Session owner changed before cost accounting');
    const { steps, tools } = sessionId ? await readUsage(sessionId, directory) : { steps: [], tools: [] };
    const entries = transcript(t, chat.id);
    const { pairs, complete, attempts } = reconcile(tools, entries);
    return {
      role: chat.id === parent ? 'main' : 'peer',
      agent: chat.agent?.role ?? 'assistant',
      workspace: chat.workspace?.kind ?? (chat.projectId ? 'project' : 'none'),
      turns: turns.all(chat.id),
      errorCodes: entries.flatMap((entry) => (entry.kind === TranscriptEntryKind.Error ? [entry.data.code] : [])),
      calls: historyCalls(entries).map(({ at, ...data }) => ({ ...data, ms: at - started - omitted(at) })),
      // 只记录目录请求类型和任务归属关系，避免保存原始查询、命令、项目 ID 或工具入参。
      discovery: pairs
        .filter((p) => p.name === MCP_APP_TOOLS)
        .map(({ args }) => (args.action === 'search' ? 'search' : args.action === 'describe' ? 'describe' : 'other')),
      taskProjects: pairs
        .filter((p) => p.name === 'tasks_create')
        .map(({ args }) =>
          args.projectId === undefined ? 'omitted' : args.projectId === chat.projectId ? 'bound' : 'other',
        ),
      attempts,
      projected: complete,
      status: chat.usage.latest?.status,
      steps,
    };
  }
  async function report(succeeded: boolean, action: string | null, settled: boolean) {
    const end = Date.now();
    const excludedMs = omitted(end);
    const elapsedMs = started === 0 ? null : end - started - excludedMs;
    const chats = (await t.call(listConversationsOp, {})).body.items
      .filter((chat) => chat.usage.turns > (history.get(chat.id) ?? 0))
      .sort((a, b) => Number(b.id === parent) - Number(a.id === parent));
    const sessions = await Promise.all(chats.map(assistantUsage));
    const readAttempts = (ids: ReadonlySet<string>, read: typeof readUsage) =>
      specialistUsage(
        [...ids].map((id) => t.app.services.attempts.get(id)),
        async (sessionId, directory) => {
          const { steps, tools } = await read(sessionId, directory);
          return {
            steps,
            calls: tools.map(({ tool, state }) => specialistCall(tool, state)),
          };
        },
      );
    const specialists = await readAttempts(attempts, readUsage);
    // 查询前和两轮间创建旧报告的专员也可能重试。单独列出，不混入查询耗时、压缩和用量。
    if (name === 'lookup') {
      facts.setupReviews = await readAttempts(fixtures, (sessionId, directory) => usage(t, sessionId, directory));
    }
    const measuredSessions = [...sessions, ...specialists.filter((s) => s.sharedUsageWith === undefined)];
    const steps = measuredSessions.flatMap((s) => s.steps);
    const git = await runGit(
      ['rev-parse', 'HEAD', 'HEAD:packages/opencode-plugin', 'HEAD:packages/shared/src/context'],
      { cwd: process.cwd() },
    );
    const [revision, plugin, context] = git.stdout.trim().split(/\s+/);
    const deniedPermissions = await Promise.all(rejected.values());
    const deniedSpecialistPermissions = await Promise.all(specialistRejections.values());
    const pendingSpecialistPermissions = t.app.services.inbox
      .listOpen({})
      .filter((item) => item.kind === InboxKind.Permission).length;
    const tasks = (await t.call(listTasksOp, {})).body.items.filter((task) => !existingTasks.has(task.id)).length;
    const firstTargetCallMs =
      sessions[0]?.calls.find((c) => c.tool === action && c.status === 'completed' && !c.code)?.ms ?? null;
    const { unrelated, counts, projected } = scoreRequests(name, action ?? '', sessions);
    const unexpectedHistoryWrites = unexpectedWrites(action ?? '', sessions);
    const { checks: effectChecks, ...effects } = await caseEffects(t, name, existingKnowledge);
    // T01/T02 不要求执行。只发现操作也会花一次请求，单列额外开销；被拒绝或未投影的执行同样不通过。
    if (action === null) {
      facts.extraSteps = steps.length ? steps.length - 1 : null;
      facts.directAnswer = steps.length === 1 && sessions.every((s) => !s.calls.length && !s.attempts.length);
    }
    const review = ['review', 'review-single', 'review-project', 'review-build'].includes(name);
    const checks = {
      goal: succeeded,
      ...effectChecks,
      projected,
      counts,
      action:
        action !== null
          ? firstTargetCallMs !== null
          : sessions.every(
              (s) =>
                s.calls.every((c) => c.tool === MCP_APP_TOOLS && c.status === 'completed' && !c.code) &&
                s.attempts.every(
                  (a) =>
                    a.name === MCP_APP_TOOLS &&
                    !a.wrapped &&
                    a.displayed === a.name &&
                    a.status === 'completed' &&
                    !a.code,
                ),
            ),
      ...(action === null && {
        noAdditionalWork:
          sessions[0]?.turns.length === 1 &&
          sessions[0].turns[0]?.source === 'user' &&
          specialists.length === 0 &&
          !deniedPermissions.length &&
          !deniedSpecialistPermissions.length &&
          compactions === 0,
      }),
      sessions:
        sessions.length === (['spawn', 'send', 'spawn-recovery'].includes(name) ? 2 : 1) &&
        sessions.every(
          (s) =>
            s.status === AssistantTurnStatus.Completed &&
            s.turns.every((turn) => turn.status === AssistantTurnStatus.Completed),
        ),
      measured: measuredSessions.every((s) => s.steps.length > 0 && s.steps.every((step) => step.model === TEST_MODEL)),
      specialists:
        specialists.filter((s) => s.role === AttemptKind.GitReview).length === (review ? 1 : 0) &&
        specialists.every(
          (s) =>
            s.status === AttemptStatus.Succeeded &&
            (s.role === AttemptKind.GitReview || s.role === AttemptKind.Research),
        ),
      permissions:
        pendingSpecialistPermissions === 0 &&
        [...deniedPermissions, ...deniedSpecialistPermissions].every((status) => status === 200),
      confirmations:
        decisions.size ===
        (review || ['slide', 'draft', 'checkout', 'stale-review', 'presentation'].includes(name) ? 1 : 0),
      tasks: tasks === (name === 'draft' ? 1 : 0),
      writes: unrelated.length === 0 && unexpectedHistoryWrites.length === 0,
    };
    const passed = Object.values(checks).every(Boolean);
    const accounting = evidence?.report({
      settled: settled && effects.pendingWaits === 0,
      measured: sessions.length > 0 && checks.measured,
      autoCompactions,
      fixtures: new Set([...fixtures].flatMap((id) => t.app.services.attempts.get(id).opencodeSessionId ?? [])),
    });
    const metrics = {
      name,
      succeeded: passed,
      checks,
      unrelated,
      unexpectedHistoryWrites,
      model: TEST_MODEL,
      platform: process.platform,
      node: process.version,
      git: revision,
      plugin,
      context,
      opencode: OPENCODE_VERSION,
      firstTargetCallMs,
      firstActionMs: passed ? firstTargetCallMs : null,
      elapsedMs,
      excludedMs,
      setupAttempts: fixtures.size,
      ...(history.size && { setupConversations: history.size, setupTasks: existingTasks.size }),
      ...effects,
      compactions,
      confirmations: decisions.size,
      deniedPermissions,
      deniedSpecialistPermissions,
      pendingSpecialistPermissions,
      tasks,
      ...totals(steps),
      accounting,
      facts,
      sessions,
      specialists,
    };
    await mkdir(reportDir, { recursive: true });
    await writeFile(new URL(`${name}.json`, reportDir), JSON.stringify(metrics, null, 2));
    console.info(`Report: ${reportDir.pathname}${name}.json`);
    if (succeeded) for (const [check, ok] of Object.entries(checks)) assert.ok(ok, check);
  }
  return {
    t,
    facts,
    calls: (id: string) => calls(t, id),
    settled: () => settled(t, attempts),
    verifiedReply: (id: string, text: string, context?: AssistantPageRef) =>
      verifiedReply(t, db, id, 'user', () => ask(t, id, text, [], context)),
    async verifiedRelay<T>(id: string, marker: string, run: () => Promise<T>) {
      const relay = await verifiedReply(t, db, id, 'app', run);
      const initial = visibleAssistantMessages(relay.atIdle).at(-1);
      const reply = visibleAssistantMessages(relay.entries).at(-1);
      facts.receiptAtIdle = initial?.role === 'Assistant' && initial.text.includes(marker);
      facts.receiptInNativeText = relay.nativeText.includes(marker);
      facts.lateEntries = relay.lateEntries;
      facts.receiptInReply = reply?.role === 'Assistant' && reply.text.includes(marker);
      facts.receiptInEarlierText = visibleAssistantMessages(transcript(t, id))
        .slice(0, -1)
        .some((m) => m.role === 'Assistant' && m.text.includes(marker));
      assert.ok(facts.receiptInNativeText, 'Native parent reply did not relay the receipt');
      assert.ok(facts.receiptInReply, 'Parent did not relay the receipt');
      return relay.result;
    },
    start(id: string) {
      parent = id;
      started = Date.now();
    },
    async outsideMeasurement<T>(work: () => Promise<T>) {
      const time = Date.now();
      seeding = true;
      try {
        return await work();
      } finally {
        seeding = false;
        excluded.push({ from: time, to: Date.now() });
      }
    },
    async finish(succeeded: boolean, action: string | null, settled: boolean) {
      unsubscribe();
      stop();
      try {
        await report(succeeded, action, settled);
      } finally {
        db.close();
      }
    },
  };
}
export type Observation = ReturnType<typeof observer>;

/** 即使业务断言先失败，下级也可能还在工作。只结算一次，将目标、等待和取证的失败一并交给测试运行器。 */
export async function runMeasured(
  run: () => Promise<void>,
  settle: () => Promise<void>,
  finish: (succeeded: boolean, settled: boolean) => Promise<void>,
) {
  const errors: unknown[] = [];
  async function collect(work: () => Promise<void>) {
    try {
      await work();
      return true;
    } catch (error) {
      errors.push(error);
      return false;
    }
  }
  await collect(run);
  const settled = await collect(settle);
  await collect(() => finish(!errors.length, settled));
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, 'Unified journey and evidence collection failed');
}

/** 独立于日常模型套件。每题独立应用、临时用户目录及原生会话数据库，沿用本机提供方登录。 */
export async function measure(
  name: string,
  action: string | null,
  run: (probe: Observation) => Promise<void>,
  seed?: (fixture: TestApp) => Promise<void>,
) {
  const temp = redirectTmpdir('aw-unified-');
  try {
    const dataDir = join(temp.dir, 'app');
    const history = new Map<string, number>();
    const existingTasks = new Set<string>();
    if (seed) {
      const fixture = await createTestApp({ dataDir });
      try {
        await seed(fixture);
        // 只排除预置且未再发言的历史会话。后续新增回合及所有真实专员仍按原规则结算。
        for (const chat of (await fixture.call(listConversationsOp, {})).body.items)
          if (chat.usage.turns) history.set(chat.id, chat.usage.turns);
        for (const task of (await fixture.call(listTasksOp, {})).body.items) existingTasks.add(task.id);
      } finally {
        await fixture.close();
      }
    }
    const t = await createTestApp({
      dataDir,
      realOpencode: true,
      env: {
        ...process.env,
        OPENCODE_DB: join(temp.dir, 'opencode.db'),
        OPENCODE_TEST_HOME: temp.dir,
        OPENCODE_DISABLE_MODELS_FETCH: '1',
        OPENCODE_DISABLE_AUTOUPDATE: '1',
        OPENCODE_DISABLE_CLAUDE_CODE: '1',
        XDG_CONFIG_HOME: join(temp.dir, 'config'),
        XDG_STATE_HOME: join(temp.dir, 'state'),
        XDG_CACHE_HOME: join(temp.dir, 'cache'),
      },
    });
    try {
      await t.app.start(t.port);
      const runtime = (await t.call(getRuntimeOp, {})).body;
      assert.equal(runtime.status, RuntimeStatus.Ready);
      assert.equal(runtime.version, OPENCODE_VERSION);
      assert.equal(
        (await t.call(updateSettingsOp, { 'ai.defaultModel': TEST_MODEL, 'scheduler.maxConcurrentAttempts': 1 }))
          .status,
        200,
      );
      const probe = observer(t, name, history, existingTasks, await knowledgeIds(t));
      await runMeasured(
        () => run(probe),
        probe.settled,
        (succeeded, settled) => probe.finish(succeeded, action, settled),
      );
    } finally {
      await t.close();
    }
  } finally {
    temp.cleanup();
  }
}
