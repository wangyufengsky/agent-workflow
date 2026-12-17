import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  budgetSnapshotSchema,
  changeSessionRuleOp,
  compactAssistantOp,
  createConversationOp,
  MCP_ASSISTANT_TOOL_PREFIX as prefix,
  SCHEDULE_CHECK_INTERVAL_MS,
  ServerEventType,
  sendAssistantMessageOp,
  sessionRequestsOp,
  sessionRuleRunsOp,
  sessionRulesOp,
  AssistantToolName as Tool,
  updateConversationOp,
  updateSettingsOp,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { createTestApp } from '../../../test/helpers/app.ts';
import { createFakeClock } from '../../../test/helpers/clock.ts';
import {
  controlledModel,
  handoffInput,
  managerModel,
  startContinuityModel,
} from '../../../test/helpers/continuity-model.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { sessionProbe } from '../../../test/helpers/session-probe.ts';
import { addProject, createTask } from '../../../test/helpers/tasks.ts';

// 单槽时，核对当前 SDK 实际请求和 AW 发送前保存的预算，不能沿用之前的模型或窗口。
function measure(db: DatabaseSync | undefined, body: { model: string }) {
  const row = db
    ?.prepare('SELECT snapshot FROM context_sends WHERE received_at IS NULL ORDER BY rowid DESC LIMIT 1')
    .get();
  if (typeof row?.snapshot !== 'string') throw new Error('Missing dispatch reservation');
  const { model, limit, window, after } = budgetSnapshotSchema.parse(JSON.parse(row.snapshot));
  if (!window?.route || window.bytes !== Buffer.byteLength(JSON.stringify(body)))
    throw new Error('Mismatched model request');
  return {
    model,
    limit,
    sent: body.model,
    route: window.route,
    requestId: window.requestId,
    bytes: window.bytes,
    projected: after + window.margin,
  };
}

const hour = 3600000;
const check = prefix + 'check_session_task';
const wait = prefix + Tool.SessionWait;
const report = prefix + Tool.ReportSchedule;
const args = {
  mode: 'time',
  delaySeconds: 60,
  reason: '等构建结果',
  resumeInstruction: '继续核对；未完成再等，成功后保存凭据',
};
it('@opencode R4b 原任务跨压缩、冷启和切换模型，两次单槽唤醒核对同一构建，完成唯一成果；小时检查恢复后停止', async () => {
  const clock = createFakeClock();
  const started = clock.now();
  const probe = await sessionProbe(clock);
  const marker = '用户任务 ' + randomUUID();
  const wakeTools: string[][] = [];
  const settledTools: string[][] = [];
  let waits = 0,
    writes = 0,
    reports = 0;
  const budgets: ReturnType<typeof measure>[] = [];
  let db: DatabaseSync | undefined;
  const model = await startContinuityModel((body) => {
    if (handoffInput(body)) return JSON.stringify({ handoff: '等待核查原构建状态，按原定次数停止。' });
    const { messages, tools = [] } = body;
    const names = tools.map((t) => t.function.name);
    const current = String(messages.findLast((m) => m.role === 'user')?.content).replaceAll('\\', '');
    const latest = messages.at(-1);
    const receipt = latest?.role === 'tool' ? String(latest.content).replaceAll('\\', '') : '';
    if (current.includes('"runId"') && names.includes(report)) {
      if (receipt) return '完成';
      const runId = current.match(/"runId"\s*:\s*"([^"]+)"/u)?.[1];
      const recovered = current.includes('"http":200');
      if (!runId || !current.includes('"id":"health"') || (!recovered && !current.includes('"http":503')))
        return '缺少服务证据';
      reports++;
      return [
        {
          name: report,
          args: {
            runId,
            revision: 1,
            disposition: recovered ? 'satisfied' : 'changed',
            summary: recovered ? '已恢复' : '未恢复',
            evidence: recovered ? 'health 200' : 'health 503',
          },
        },
      ];
    }
    if (!current.includes(marker) || !current.includes(probe.id)) return '缺少任务范围';
    budgets.push(measure(db, body));
    if (receipt.includes('"waitId"')) {
      waits++;
      settledTools.push(names);
      return '已登记';
    }
    if (current.includes('"wait"')) wakeTools.push(names);
    if (!names.includes(check)) return '缺少检查权限';
    if (!receipt) return [{ name: check, args: { action: 'check' } }];
    if (receipt.includes('"file"')) {
      writes++;
      return '已生成结果';
    }
    if (!receipt.includes(probe.id)) return '没有同一构建证据';
    if (receipt.includes('"state":"pending"')) return [{ name: wait, args }];
    if (receipt.includes('"state":"success"')) return [{ name: check, args: { action: 'save' } }];
    return '无法验证';
  }, 88000);
  const open = (dataDir?: string) =>
    createTestApp({
      clock,
      ...(dataDir && { dataDir }),
      realOpencode: true,
      env: { ...model.env, OPENCODE_DISABLE_MODELS_FETCH: '1' },
    });
  let t = await open();
  const slots: number[] = [];
  const start = async () => {
    t.app.events.subscribe((e) => {
      if (e.type === ServerEventType.ModelSlotsUpdated) slots.push(e.data.inUse);
    });
    db = new DatabaseSync(join(t.dataDir, 'app.db'), { readOnly: true });
    await t.app.start(t.port);
  };
  try {
    await start();
    await t.call(updateSettingsOp, {
      'ai.contextEngine': true,
      'scheduler.maxConcurrentAttempts': 1,
      'ai.defaultModel': controlledModel,
    });
    const { id } = (await t.call(createConversationOp, {})).body;
    const idle = (turns: number) =>
      waitForEvent(
        t.app.events,
        ServerEventType.AssistantUpdated,
        (c) => c.id === id && !c.busy && c.usage.turns >= turns,
        40000,
      );
    const advance = async (ms: number) => {
      for (let left = ms; left >= 0; left -= SCHEDULE_CHECK_INTERVAL_MS) {
        clock.advance(Math.min(left, SCHEDULE_CHECK_INTERVAL_MS));
        await t.app.services.schedules.settled();
      }
    };
    const state = async () => (await t.call(sessionRequestsOp, { id })).body;
    const followUp = { target: probe.build, maxChecks: 3, expiresAt: started + hour, saveReceipt: true };
    const first = idle(1);
    const request = {
      id,
      text: marker + ' 构建 ' + probe.id + '，请先查再等，成功后保存回执。',
      context: { page: 'home' as const, params: {} },
      followUp,
    };
    expect((await t.call(sendAssistantMessageOp, request)).status).toBe(200);
    await first;
    expect(probe.hits).toEqual([{ path: '/builds/' + probe.id, at: started }]);
    expect((await state()).wait).toMatchObject({
      mode: 'time',
      status: 'waiting',
      task: { id: probe.id, used: 1, maxChecks: 3 },
    });
    expect((await t.call(compactAssistantOp, { id })).status).toBe(204);
    const { dataDir } = t;
    db?.close();
    db = undefined;
    await t.close();
    t = await open(dataDir);
    await start();
    for (const n of [2, 3]) {
      if (n === 3) {
        // 此轮把第二个受控 Provider 显式选作前台模型，服务地址和有效预算一同改变。
        const modelPreference = { model: managerModel, variant: null };
        expect((await t.call(updateConversationOp, { id, modelPreference })).status).toBe(200);
      }
      const firstRequest = budgets.length;
      const done = idle(n);
      await advance(59999);
      expect(probe.hits).toHaveLength(n - 1);
      await advance(1);
      await done;
      const expected =
        n === 2
          ? { model: controlledModel, sent: 'primary', limit: 85000 }
          : { model: managerModel, sent: 'manager', limit: 61000 };
      expect(budgets.length).toBeGreaterThan(firstRequest);
      for (const measurement of budgets.slice(firstRequest)) {
        expect(measurement).toMatchObject(expected);
        expect(measurement.projected).toBeLessThan(expected.limit * 0.75);
      }
      expect(probe.hits.at(-1)).toEqual({ path: '/builds/' + probe.id, at: started + (n - 1) * 60000 });
      if (n === 2)
        expect((await state()).wait).toMatchObject({ task: { id: probe.id, used: 2 }, deadlineAt: started + 120000 });
    }
    expect((await state()).wait).toBeNull();
    expect({ writes, waits }).toEqual({ writes: 1, waits: 2 });
    expect(new Set(budgets.map((b) => b.route)).size).toBe(2);
    expect(new Set(budgets.map((b) => b.requestId)).size).toBe(budgets.length);
    expect(settledTools.map((names) => names.filter((n) => n.startsWith(prefix)))).toEqual([[], []]);
    expect(wakeTools.length).toBeGreaterThan(3);
    for (const tools of wakeTools) expect([...tools].sort()).toEqual([check, wait].sort());
    const files = t.app.services.assistant.files(id);
    expect(files).toHaveLength(1);
    const file = await readFile(join(t.app.services.assistant.filesDir(id), files[0]?.path ?? ''), 'utf8');
    expect(JSON.parse(file)).toMatchObject({ id: probe.id, state: 'success', checkedAt: started + 120000 });
    const spec = {
      title: '健康检查',
      instruction: '按小时核对测试服务',
      changesOnly: true,
      frequency: { kind: 'interval' as const, minutes: 60 },
      stopWhen: '服务可用',
      check: probe.service,
    };
    const created = await t.call(changeSessionRuleOp, { id, action: 'create', clientKey: randomUUID(), spec });
    expect(created.status).toBe(200);
    for (const n of [4, 5]) {
      const done = idle(n);
      await advance(hour);
      await done;
    }
    await advance(2 * hour);
    expect(probe.hits.slice(3)).toEqual([1, 2].map((n) => ({ path: '/ready', at: started + 120000 + n * hour })));
    expect(reports).toBe(2);
    const rule = (await t.call(sessionRulesOp, { id })).body.items[0];
    expect(rule).toMatchObject({ status: 'ended', used: 2, problem: 'satisfied' });
    const runs = (await t.call(sessionRuleRunsOp, { id, ruleId: created.body.id })).body.items;
    expect(runs.map((r) => r.status)).toEqual(['satisfied', 'changed']);
    expect(model.errors).toEqual([]);
    expect(JSON.stringify(model.requests).includes('TEST_INTERNAL_DO_NOT_SEND')).toBe(false);
    expect(Math.max(...slots)).toBe(1);
    expect(model.peak()).toBe(1);
    if (process.env.AW_WAKE_EVIDENCE) {
      const offsets = probe.hits.map((hit) => hit.at - started);
      await writeFile(
        process.env.AW_WAKE_EVIDENCE,
        JSON.stringify({ budgets, offsets, waits, writes, reports, peak: model.peak() }, null, 2),
      );
    }
  } finally {
    db?.close();
    await t.close();
    await model.close();
    await probe.close();
  }
}, 180000);

it('@opencode R-F 普通用户消息跨冷启和压缩只核对原项目任务，真正再等一次，按次数停下', async () => {
  const clock = createFakeClock();
  const checks: string[][] = [];
  const delayed = { ...args, delaySeconds: 15, reason: '核对项目任务', resumeInstruction: '只查原任务' };
  let taskId = '',
    registered = 0,
    verified = 0;
  const model = await startContinuityModel((body) => {
    if (handoffInput(body)) return JSON.stringify({ handoff: '原项目任务仍待核查，只确认该任务。' });
    const { messages, tools = [] } = body;
    const user = String(messages.findLast((m) => m.role === 'user')?.content).replaceAll('\\', '');
    const last = messages.at(-1);
    const receipt = last?.role === 'tool' ? String(last.content).replaceAll('\\', '') : '';
    if (!taskId || !user.includes(taskId)) return '无关请求';
    if (receipt.includes('"waitId"')) {
      registered++;
      return '已登记';
    }
    if (!user.includes('"wait"')) {
      if (receipt || !tools.some((t) => t.function.name === wait)) return '缺少登记条件';
      return [{ name: wait, args: { ...delayed, onWake: 'check', taskId, maxChecks: 2 } }];
    }
    if (!user.includes('"taskStatus":"draft"') || !user.includes('"maxChecks":2')) return '未看到当次任务状态';
    if (!receipt) {
      checks.push(tools.map((t) => t.function.name).sort());
      return [{ name: check, args: { action: 'check' } }];
    }
    if (!receipt.includes(taskId) || !receipt.includes('draft')) return '没有核实结果';
    verified++;
    if (user.includes('"nextAction":"wait"') && user.includes('"used":1')) return [{ name: wait, args: delayed }];
    if (!user.includes('"nextAction":"report"') || !user.includes('"used":2')) return '缺少最终观测';
    return '任务仍为草稿，已检查两次。';
  }, 88000);
  const open = (dataDir?: string) =>
    createTestApp({
      clock,
      realOpencode: true,
      ...(dataDir && { dataDir }),
      env: { ...model.env, OPENCODE_DISABLE_MODELS_FETCH: '1' },
    });
  let t = await open();
  try {
    await t.app.start(t.port);
    await t.call(updateSettingsOp, {
      'ai.contextEngine': true,
      'scheduler.maxConcurrentAttempts': 1,
      'ai.defaultModel': controlledModel,
    });
    const { project } = await addProject(t);
    taskId = (await createTask(t, { projectId: project.id, workflow: 'feature', start: false })).id;
    const { id } = (await t.call(createConversationOp, { projectId: project.id })).body;
    const idle = (n: number) =>
      waitForEvent(
        t.app.events,
        ServerEventType.AssistantUpdated,
        (c) => c.id === id && !c.busy && c.usage.turns >= n,
        40000,
      );
    const state = async () => (await t.call(sessionRequestsOp, { id })).body;
    const first = idle(1);
    expect(
      (
        await t.call(sendAssistantMessageOp, {
          id,
          text: '等15秒后再帮我看本项目的任务 ' + taskId + ' 是否完成，未完成再等15秒，最多两次。',
          context: { page: 'home', params: {} },
        })
      ).status,
    ).toBe(200);
    await first;
    expect((await state()).wait?.task).toMatchObject({ id: taskId, used: 0, maxChecks: 2 });
    expect((await t.call(compactAssistantOp, { id })).status).toBe(204);
    const { dataDir } = t;
    await t.close();
    t = await open(dataDir);
    await t.app.start(t.port);
    for (const n of [2, 3]) {
      const done = idle(n);
      clock.advance(15000);
      await t.app.services.schedules.settled();
      await done;
      if (n === 2)
        expect((await state()).wait).toMatchObject({ status: 'waiting', task: { id: taskId, used: 1, maxChecks: 2 } });
    }
    expect(await state()).toMatchObject({ wait: null, lastWait: { task: { id: taskId, used: 2, maxChecks: 2 } } });
    expect(checks).toEqual([[check, wait].sort(), [check, wait].sort()]);
    expect({ registered, verified, peak: model.peak() }).toEqual({ registered: 2, verified: 2, peak: 1 });
    expect(JSON.stringify(t.app.services.assistant.transcript(id, 0))).toContain('任务仍为草稿，已检查两次。');
    expect(t.app.services.assistant.files(id)).toEqual([]);
  } finally {
    await t.close();
    await model.close();
  }
}, 160000);
