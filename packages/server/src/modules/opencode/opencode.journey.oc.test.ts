import { randomInt, randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AssistantPage,
  changeSessionRuleOp,
  compactAssistantOp,
  confirmAssistantCallOp,
  createConversationOp,
  DevelopmentRole,
  DevelopmentWorkspaceKind,
  getAssistantContextOp,
  grantSessionAccessOp,
  listConfirmationsOp,
  openDevelopmentConversationOp,
  PermissionMode,
  SCHEDULE_CHECK_INTERVAL_MS,
  ServerEventType,
  sendAssistantMessageOp,
  sessionRequestOp,
  sessionRequestsOp,
  sessionRuleRunsOp,
  sessionRulesOp,
  setConversationPermissionModeOp,
  updateConversationOp,
  updateSettingsOp,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { createTestApp } from '../../../test/helpers/app.ts';
import { testCipher } from '../../../test/helpers/cipher.ts';
import { createFakeClock } from '../../../test/helpers/clock.ts';
import { controlledModel, managerModel } from '../../../test/helpers/continuity-model.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import {
  audit,
  clarified,
  delay,
  failed,
  hourly,
  orderJourney,
  recovered,
  replace,
  request,
  restriction,
  stale,
  unchanged,
} from '../../../test/helpers/order-journey.ts';
import { sessionProbe } from '../../../test/helpers/session-probe.ts';
import { settleSummary } from '../../../test/helpers/summary-events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

const minute = 60000,
  hour = 60 * minute;
it('@opencode 订单兼容旅程：单槽跨项目反问、重启后合并、取消旧等待、离线补查到恢复、旧摘要与现状核对', async () => {
  const model = await orderJourney();
  let clock = createFakeClock(Date.parse('2026-03-10T08:50:00Z'));
  const open = (dataDir?: string) =>
    createTestApp({ ...(dataDir && { dataDir }), realOpencode: true, cipher: testCipher, clock, env: model.env });
  let t = await open();
  const probe = await sessionProbe({ now: () => clock.now() }, 'failed');
  const slots: number[] = [];
  const logs: unknown[] = [];
  const listen = async () => {
    logs.push(t.logs);
    t.app.events.subscribe((e) => {
      if (e.type === ServerEventType.ModelSlotsUpdated) slots.push(e.data.inUse);
    });
    await t.app.start(t.port);
  };
  const idle = async (id: string, condition: () => boolean = () => true) => {
    if (t.app.services.assistant.get(id).busy || !condition())
      await waitForEvent(
        t.app.events,
        ServerEventType.AssistantUpdated,
        (c) => c.id === id && !c.busy && condition(),
        30000,
      );
  };
  const say = async (id: string, text: string) => {
    expect(
      (await t.call(sendAssistantMessageOp, { id, text, context: { page: AssistantPage.Home, params: {} } })).status,
    ).toBe(200);
    await idle(id);
  };
  const restart = async (ms = 0) => {
    const { dataDir } = t;
    await t.close();
    clock = createFakeClock(clock.now() + ms);
    t = await open(dataDir);
    await listen();
  };
  const advance = async (ms: number) => {
    for (let left = ms; left >= 0; left -= SCHEDULE_CHECK_INTERVAL_MS) {
      clock.advance(Math.min(SCHEDULE_CHECK_INTERVAL_MS, left));
      await t.app.services.schedules.settled();
    }
  };
  try {
    await listen();
    expect(
      (
        await t.call(updateSettingsOp, {
          'scheduler.maxConcurrentAttempts': 1,
          'ai.defaultModel': controlledModel,
          'ai.contextEngine': false,
        })
      ).status,
    ).toBe(200);
    const amount = '退款上限' + randomInt(10001, 99999) + '，重复通知只回执';
    const field = 'notice_serial_' + randomUUID().slice(0, 8);
    const secret = randomUUID(),
      draft = '退款上限4200';
    const a = await addProject(t);
    const b = await addProject(t, { files: { 'rules.txt': amount, 'other/private.txt': secret } });
    const c = await addProject(t, { files: { 'private.txt': secret } });
    const heads = () => Promise.all([a, b, c].map(async ({ repo }) => (await repo.git('rev-parse', 'HEAD')).trim()));
    const before = await heads();
    const commit = before[1];
    if (!commit) throw new Error('Missing legacy commit');
    await writeFile(join(b.repo.path, 'rules.txt'), draft);
    const id = (await t.call(createConversationOp, { projectId: a.project.id, title: '新订单' })).body.id;
    const target = (
      await t.call(openDevelopmentConversationOp, {
        projectId: c.project.id,
        kind: DevelopmentWorkspaceKind.Direct,
        agentId: DevelopmentRole.Build,
      })
    ).body.id;
    const title = '公共组件核对';
    expect((await t.call(updateConversationOp, { id: target, title })).status).toBe(200);
    const decoy = await t.call(createConversationOp, { projectId: c.project.id, title });
    expect(decoy.status).toBe(201);
    const other = decoy.body.id;
    expect(other).not.toBe(target);
    await t.call(setConversationPermissionModeOp, { id: target, permissionMode: PermissionMode.Full });
    const transcript = (owner = id) => t.app.services.assistant.transcript(owner, 0).entries;
    await say(target, secret);
    await say(target, '已有决定 ' + field);
    expect(t.app.services.assistant.get(other).title).toBe(t.app.services.assistant.get(target).title);
    const seq = transcript(target).find((e) => JSON.stringify(e).includes(field))?.seq;
    if (!seq) throw new Error('Missing existing decision');
    model.grants.legacy = (
      await t.call(grantSessionAccessOp, {
        id,
        projectId: b.project.id,
        paths: ['rules.txt'],
        returnPaths: ['rules.txt'],
      })
    ).body.id;
    model.grants.shared = (
      await t.call(grantSessionAccessOp, {
        id,
        projectId: c.project.id,
        targetId: target,
        history: [seq],
        returnHistory: [seq],
      })
    ).body.id;
    const begin = model.requests.length;
    const requests = async () => (await t.call(sessionRequestsOp, { id })).body;
    await say(id, request);
    const opened = await requests();
    expect(opened.items).toHaveLength(2);
    expect(opened.wait).toMatchObject({ mode: 'all', status: 'waiting' });
    const old = opened.items.find((i) => i.projectId === b.project.id);
    if (!old) throw new Error('Missing legacy request');
    expect(old).toMatchObject({ commit, dirty: true });
    // A 的补充已经提交，B 尚在单槽队列中。此时没有视图或订阅者负责推进。
    await idle(id, () => model.events.includes('supplement'));
    expect(model.events).toEqual(['clarify', 'component', 'supplement']);
    await restart();
    await idle(id, () => model.events.includes('combined'));
    const after = await requests();
    expect(after.lastWait).toMatchObject({ status: 'satisfied', received: 2 });
    expect(model.events).toEqual(['clarify', 'component', 'supplement', 'legacy', 'combined']);
    expect(JSON.stringify(transcript()).split('兼容方案结论 ' + amount + ' ' + field)).toHaveLength(2);
    const verified = [];
    for (const job of after.items) {
      const read = async (owner: string) => (await t.call(sessionRequestOp, { id: owner, requestId: job.id })).body;
      const {
        messages: mine,
        projectName,
        status,
        autoTurns,
        unknownTurns,
        tokensInput,
        tokensOutput,
      } = await read(id);
      verified.push({ projectName, id: job.id, status, autoTurns, unknownTurns, tokensInput, tokensOutput });
      expect((await read(job.targetId)).messages).toEqual(mine);
      if (job.id === old.id) {
        expect(mine.map((m) => m.kind)).toEqual(['question', 'clarify', 'supplement', 'answer']);
        expect(mine[2]?.text).toBe(clarified);
        expect(mine[3]?.text).toBe(amount);
      } else {
        expect(job.targetId).toBe(target);
        expect(mine.at(-1)?.text).toBe(field);
      }
    }
    expect(transcript(other)).toHaveLength(0);
    await say(id, delay);
    expect((await requests()).wait).toMatchObject({ mode: 'time', status: 'waiting' });
    await say(id, replace);
    expect((await requests()).wait).toBeNull();
    const previous = model.requests.length;
    await advance(10 * minute);
    expect(model.requests).toHaveLength(previous);
    await say(id, hourly);
    const pending = (await t.call(listConfirmationsOp, { id })).body.items;
    expect(pending).toHaveLength(1);
    const first = pending[0];
    if (!first) throw new Error('Missing confirmation');
    // 在审批时绑定实际构建。模型提议和离线补跑都不能替代用户选择目标。
    const { spec } = changeSessionRuleOp.input.parse(first.input);
    if (!spec) throw new Error('Missing check spec');
    expect(spec.check).toBeUndefined();
    const confirmed = await t.call(confirmAssistantCallOp, { id: first.id, ruleSpec: { ...spec, check: probe.build } });
    expect(confirmed.body.result?.ok).toBe(true);
    expect(probe.hits).toEqual([]);
    await idle(id);
    const list = async () => (await t.call(sessionRulesOp, {})).body.items;
    const rule = (await list())[0];
    if (!rule) throw new Error('Missing rule');
    const runs = async () => (await t.call(sessionRuleRunsOp, { id, ruleId: rule.id })).body.items;
    expect(rule.nextRunAt).toBe(clock.now() + hour);
    await advance(hour);
    await idle(id);
    expect(await runs()).toMatchObject([{ status: 'changed' }]);
    // OpenCode 在首次初始化目录时选择由谁负责上下文管理。
    expect(
      (await t.call(updateSettingsOp, { 'ai.contextEngine': true, 'ai.contextSummaryModel': managerModel })).status,
    ).toBe(200);
    await restart(2 * hour + 35 * minute);
    await advance(0);
    await idle(id);
    expect(await runs()).toMatchObject([{ status: 'unchanged', missed: 1 }, { status: 'changed' }]);
    await say(id, stale);
    await settleSummary(t, id);
    await say(id, restriction);
    await settleSummary(t, id);
    expect((await t.call(compactAssistantOp, { id })).status).toBe(204);
    await advance(25 * minute);
    await idle(id);
    const records = await runs();
    expect(records.map((r) => r.status)).toEqual(['satisfied', 'unchanged', 'changed']);
    expect(records.map((r) => r.observation)).toMatchObject(
      ['success', 'failure', 'failure'].map((state) => ({ state, id: probe.id, http: 200 })),
    );
    for (const record of records) expect(record.report?.evidence).toContain(probe.id);
    expect(await list()).toMatchObject([
      { id: rule.id, status: 'ended', used: 3, nextRunAt: null, latest: { id: records[0]?.id } },
    ]);
    const history = JSON.stringify(transcript());
    // 只通知首轮变化和恢复。不能用模型的判词替代已绑定构建的实测状态。
    const notices = transcript().flatMap((e) => (e.kind === 'text' && e.origin?.kind === 'schedule' ? [e.origin] : []));
    expect(notices).toMatchObject([
      { runId: records[2]?.id, result: { disposition: 'changed', observation: { id: probe.id, state: 'failure' } } },
      { runId: records[0]?.id, result: { disposition: 'satisfied', observation: { id: probe.id, state: 'success' } } },
    ]);
    for (const phrase of [failed, unchanged, recovered]) expect(history).not.toContain(phrase);
    for (const state of ['failure', 'success']) expect(history.split(probe.id + ' · ' + state)).toHaveLength(2);
    const stopped = model.requests.length;
    await advance(4 * hour);
    expect(model.requests).toHaveLength(stopped);
    expect(probe.hits.map((h) => h.path)).toEqual(Array(3).fill('/builds/' + probe.id));
    const wire = JSON.stringify(model.requests);
    expect(wire).not.toContain(probe.origin);
    expect(wire).not.toContain('TEST_INTERNAL_DO_NOT_SEND');
    // HTTP 完成回执和可见文本流独立到达。
    const finalText = waitForEvent(
      t.app.events,
      ServerEventType.AssistantTranscript,
      (e) =>
        e.conversationId === id &&
        e.entries.some((part) => part.kind === 'text' && part.data.text.includes('核查原文')),
    );
    await Promise.all([say(id, audit), finalText]);
    await settleSummary(t, id);
    const answer = JSON.stringify(transcript().at(-1));
    for (const fact of ['均已停止', b.project.name, c.project.name, commit, amount, field])
      expect(answer).toContain(fact);
    const actual = JSON.stringify(
      model.requests.findLast((r) => r.model === 'primary' && String(r.messages.at(-1)?.content).includes(audit))
        ?.messages,
    );
    for (const fact of ['[AW prior work]', stale, restriction, amount, field, probe.id + ' · success'])
      expect(actual).toContain(fact);
    const context = (await t.call(getAssistantContextOp, { id })).body;
    expect(context.management?.events.some((e) => e.status === 'applied')).toBe(true);
    expect((await requests()).items).toHaveLength(2);
    expect(await list()).toHaveLength(1);
    expect(model.events).toEqual([
      'clarify',
      'component',
      'supplement',
      'legacy',
      'combined',
      'check',
      'check',
      'check',
    ]);
    expect(verified.reduce((sum, request) => sum + request.autoTurns, 0)).toBe(5);
    expect(verified.every((request) => request.unknownTurns === 0)).toBe(true);
    expect(model.errors).toEqual([]);
    expect(Math.max(...slots)).toBe(1);
    expect(slots).toContain(0);
    const receipts = [id, old.targetId, target].flatMap((owner) => t.app.services.assistant.automation.list(owner));
    expect(receipts.filter((row) => row.kind === 'resume')).toMatchObject([{ status: 'completed' }]);
    const executions = receipts.filter((row) => row.kind === 'schedule');
    expect(executions).toHaveLength(3);
    const sent = receipts.filter((row) => row.status === 'completed');
    expect(sent.every((row) => row.messageId && row.sessionId)).toBe(true);
    expect(new Set(sent.map((row) => row.messageId)).size).toBe(sent.length);
    expect(await heads()).toEqual(before);
    const visible = JSON.stringify([model.requests.slice(begin), transcript(), transcript(old.targetId), logs]);
    for (const denied of [secret, draft]) expect(visible.includes(denied)).toBe(false);
    expect(await readFile(join(b.repo.path, 'rules.txt'), 'utf8')).toBe(draft);
    expect((await b.repo.git('status', '--porcelain')).trim()).toBe('M rules.txt');
    for (const { repo } of [a, c]) expect((await repo.git('status', '--porcelain')).trim()).toBe('');
    if (process.env.AW_JOURNEY_EVIDENCE) {
      const evidence = {
        events: model.events,
        slots,
        commit,
        amount,
        field,
        heads: before,
        answer: JSON.parse(answer).data.text,
        requests: verified,
        deliveries: receipts.map(({ kind, status, sessionId, messageId, turnId }) => ({
          kind,
          status,
          sessionId,
          messageId,
          turnId,
        })),
        runs: records.map(({ id, dueAt, missed, status, observation }) => ({ id, dueAt, missed, status, observation })),
        summaries: context.management?.events.map(({ status, first, last, reason }) => ({
          status,
          first,
          last,
          reason,
        })),
      };
      await writeFile(process.env.AW_JOURNEY_EVIDENCE, JSON.stringify(evidence, null, 2));
    }
  } finally {
    await t.close();
    await model.close();
    await probe.close();
  }
}, 150000);
