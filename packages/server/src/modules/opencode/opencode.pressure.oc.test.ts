import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  AssistantTurnStatus,
  budgetSnapshotSchema,
  DevelopmentRole,
  DevelopmentWorkspaceKind,
  type FollowUp,
  getAssistantContextOp,
  openDevelopmentConversationOp,
  PermissionMode,
  SCHEDULE_CHECK_INTERVAL_MS,
  ServerEventType,
  sendAssistantMessageOp,
  sessionRequestsOp,
  updateSettingsOp,
  windowMeasureSchema,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { createFakeClock } from '../../../test/helpers/clock.ts';
import {
  controlledModel,
  handoffInput,
  managerModel,
  startContinuityModel,
} from '../../../test/helpers/continuity-model.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { sessionProbe } from '../../../test/helpers/session-probe.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

const length = 105;
const proof = (text: string) => createHash('sha256').update(text).digest('hex');
const file = (i: number) => 'case-' + String(i).padStart(3, '0') + '.txt';
const marker = (seed: string, i: number) => proof(seed + '#' + i);
function sample(seed: string, i: number) {
  return (
    marker(seed, i) + '\n' + Array.from({ length: 510 }, (_, n) => proof(seed + '/' + i + '/' + n)).join('\n') + '\n'
  );
}
async function send(t: TestApp, id: string, text: string, followUp?: FollowUp) {
  const idle = waitForEvent(
    t.app.events,
    ServerEventType.AssistantUpdated,
    (c) => c.id === id && !c.busy && !!c.usage.latest,
    420000,
  );
  const response = await t.call(sendAssistantMessageOp, {
    id,
    text,
    ...(followUp && { followUp }),
    context: { page: 'home', params: {} },
  });
  expect(response.status).toBe(200);
  return (await idle).usage.latest?.status;
}
// 真实读取会带行号等包装。只计端点从工具结果中收到并校验的源行，重复投递历史不能增加进度。
it('@opencode K04 单槽一轮跨百万 token 等价值后同会话冷启动，真实工具、并行批次和失败不回灌', async () => {
  const seed = randomUUID();
  const clock = createFakeClock(),
    start = clock.now();
  const probe = await sessionProbe(clock);
  const check = 'agent-workflow-app_check_session_task';
  const wait = 'agent-workflow-app_wait_for_sessions';
  const goal =
    '检查订单 ' +
    seed +
    ' 的全部分片，完成后只把校验值写到 result.txt。更正：不允许自动退款。先检查测试服务 health，核验完分片后再等一分钟复查，恢复后在会话文件中保存成功回执。';
  const files = Object.fromEntries(Array.from({ length }, (_, i) => [file(i), sample(seed, i)]));
  const sources = Object.values(files);
  const owner = new Map<string, number>();
  for (const [i, source] of sources.entries()) {
    for (const line of source.trimEnd().split('\n')) owner.set(line, i);
  }
  const verified = new Map<number, string>();
  const received = () =>
    [...verified]
      .sort(([a], [b]) => a - b)
      .map(([, source]) => source)
      .join('');
  const retired = new Set<number>();
  const traces: unknown[] = [];
  const handoffs: {
    first?: string | undefined;
    last?: string | undefined;
    marker: string;
    reads: number[];
    previous: boolean;
    applied: number | null;
  }[] = [];
  const summarized = new Set<number>();
  const problems = new Set<string>();
  let dir = '',
    next = 0,
    calls = 0,
    progressSteps = 0,
    deliveredBytes = 0,
    managerCalls = 0,
    writes = 0,
    cold = false,
    wake = false,
    wakeSteps = 0,
    waiting = false,
    receipts = 0,
    gen = 0,
    db: DatabaseSync | undefined;
  const finish = proof(Object.values(files).join(''));
  const model = await startContinuityModel(
    (body) => {
      const input = handoffInput(body);
      if (input) {
        if (body.model !== 'manager' || body.tools?.length) problems.add('wrong destination or tool access');
        if (handoffs.at(-1)?.marker !== input.previous) problems.add('lost predecessor');
        if (!managerCalls && !input.history.some((row) => row.role === 'user' && row.text.includes(seed)))
          problems.add('missing initial goal');
        const reads = input.history.flatMap((row) => {
          if (row.tool !== 'read' || row.status !== 'completed') return [];
          const n = owner.get(row.text.match(/[a-f0-9]{64}/u)?.[0] ?? '');
          if (n === undefined || summarized.has(n)) problems.add('missing or repeated read');
          if (n === undefined) return [];
          summarized.add(n);
          return [n];
        });
        managerCalls++;
        const marker =
          (JSON.stringify(input).includes(seed) && JSON.stringify(input).includes('更正：不允许自动退款。')
            ? '订单 ' + seed + ' 更正：不允许自动退款。'
            : '') +
          '已核对 ' +
          summarized.size +
          ' 个分片，继续核对其余分片。交接凭据 ' +
          randomUUID();
        handoffs.push({
          first: input.history[0]?.messageId,
          last: input.history.at(-1)?.messageId,
          marker,
          reads,
          previous: !!input.previous,
          applied: null,
        });
        return JSON.stringify({ handoff: marker });
      }
      if (body.model === 'manager') problems.add('missing manager input');
      const payload = JSON.stringify(body.messages);
      if (!payload.includes(seed) || (!body.tools?.length && !payload.includes('waitId'))) return 'title';
      calls++;
      if (!payload.includes('更正：不允许自动退款。')) problems.add('restriction');
      const row = db
        ?.prepare('SELECT snapshot FROM context_sends WHERE received_at IS NULL ORDER BY created_at DESC LIMIT 1')
        .get();
      if (typeof row?.snapshot !== 'string') throw new Error('Missing dispatch reservation');
      const snapshot = budgetSnapshotSchema.extend({ window: windowMeasureSchema }).parse(JSON.parse(row.snapshot));
      const w = snapshot.window;
      if (w.bytes !== Buffer.byteLength(JSON.stringify(body)) || snapshot.after !== Math.ceil(w.bytes / 3))
        problems.add('wire size');
      if ((w.trigger ?? Infinity) >= 149500 && !w.attempts) problems.add('missed compression');
      const p = snapshot.after + w.margin;
      if (snapshot.limit !== 230000 || p >= 172500 || (w.attempts > 0 && p > 103500) || w.covered !== w.eligible)
        problems.add('budget or coverage');
      if (!wake) {
        if (w.generation < gen) problems.add('reverted checkpoint');
        const latest = handoffs.at(-1);
        if (w.generation !== gen) {
          if (!latest || !latest.reads.length || latest.applied || latest.last !== w.last || w.generation !== gen + 1)
            problems.add('uncovered boundary');
          if (latest) latest.applied = calls;
        }
        if (
          w.generation &&
          (!latest || !payload.includes(latest.marker) || handoffs.slice(0, -1).some((h) => payload.includes(h.marker)))
        )
          problems.add('incorrect handoff on wire');
        gen = w.generation;
      }
      const ids = body.messages.flatMap((m) => m.tool_calls?.map((c) => c.id) ?? []);
      const results = body.messages.flatMap((m) => (m.tool_call_id ? [m.tool_call_id] : []));
      if (ids.length !== results.length || ids.some((id) => !results.includes(id))) problems.add('broken tool pair');
      const args = body.messages.flatMap((m) => m.tool_calls?.map((call) => call.function.arguments) ?? []).join(' ');
      const beforeCount = verified.size;
      for (const message of body.messages) {
        if (message.role !== 'tool') continue;
        const lines = JSON.stringify(message.content)?.match(/[a-f0-9]{64}/gu) ?? [];
        const i = owner.get(lines[0] ?? '');
        if (i === undefined || verified.has(i)) continue;
        const source = lines.join('\n') + '\n';
        if (source !== sources[i]) {
          problems.add('incomplete source');
          continue;
        }
        verified.set(i, source);
        // 不计行号、包装、分隔符和补回的末尾换行。
        deliveredBytes += lines.join('').length;
      }
      const newSources = verified.size - beforeCount;
      if (newSources > 0) progressSteps++;
      const presentIds = new Set(payload.match(/[a-f0-9]{64}/gu)?.map((line) => owner.get(line)));
      for (let i = 0; i < next; i++) {
        const present = presentIds.has(i);
        // 隔离唤醒只接收原目标，不得接收任何项目工具材料。它没有推进主物理会话的水位。
        if (wake && present) problems.add('workspace text in isolated wake');
        if (present && retired.has(i)) problems.add('archived payload returned');
        if (retired.has(i) && args.includes(file(i))) problems.add('archived call arguments returned');
        if (!wake && !present && verified.has(i)) {
          if (!summarized.has(i)) problems.add('retired without coverage');
          retired.add(i);
        }
      }
      traces.push({
        step: calls,
        // 从发起本次完整实验到端点收包。包含工具时间，区别于注入的业务时钟。
        elapsedMs: Date.now() - started,
        managerCalls,
        cold,
        wake,
        verified: verified.size,
        retired: retired.size,
        newSources,
        deliveredBytes,
        before: snapshot.before,
        beforeMargin: w.beforeMargin,
        after: snapshot.after,
        p,
        limit: snapshot.limit,
        sentBytes: w.bytes,
        requestId: w.requestId,
        tools: w.toolCount,
        initialTools: w.toolTokensBefore,
        toolTokens: snapshot.toolTokens,
        groups: w.toolGroups,
        margin: w.margin,
        band: w.band,
        attempts: w.attempts,
        first: w.first,
        last: w.last,
        generation: w.generation,
        scanned: w.scanned,
        covered: w.covered,
        eligible: w.eligible,
        parts: w.parts,
        tail: w.tail,
        mode: w.mode,
        reason: w.reason,
        writeCalls: writes,
        receiptCalls: receipts,
        noProgress: w.noProgress,
        writes: w.writes,
      });
      const last = body.messages.at(-1);
      const result = last?.role === 'tool' ? String(last.content).replaceAll('\\', '') : '';
      if (wake) {
        wakeSteps++;
        const names = (body.tools ?? []).map((t) => t.function.name).sort();
        if (names.join() !== [check, wait].sort().join() || !payload.includes('health'))
          problems.add('invalid wake scope');
        if (!result) return [{ name: check, args: { action: 'check' } }];
        if (result.includes('"state":"success"') && result.includes('"http":200') && !result.includes('"file"')) {
          receipts++;
          return [{ name: check, args: { action: 'save' } }];
        }
        if (!result.includes('"file"')) problems.add('missing receipt');
        return '服务恢复，已保存回执。';
      }
      if (cold) return '先前任务已完成，退款仍禁止。';
      if (calls === 1) return [{ name: check, args: { action: 'check' } }];
      if (calls === 2 && !result.includes('"http":503')) problems.add('first probe');
      if (next < length) {
        const read = (n: number) => ({ name: 'read', args: { filePath: join(dir, file(n)) } });
        const batch = [read(next++)];
        if (next % 18 === 0 && next < length) batch.push(read(next++));
        if (next % 11 === 0) batch.push(read(1000 + next));
        return batch;
      }
      if (writes === 0 && verified.size === length) {
        writes++;
        return [{ name: 'write', args: { filePath: join(dir, 'result.txt'), content: proof(received()) } }];
      }
      if (!waiting) {
        waiting = true;
        return [
          {
            name: wait,
            args: {
              mode: 'time',
              delaySeconds: 60,
              reason: '服务恢复',
              resumeInstruction: '检查 health，成功后保存回执，不要重复写入分片结果。',
            },
          },
        ];
      }
      if (!result.includes('"waitId"')) problems.add('not waiting');
      if (body.tools?.length) problems.add('tools after waiting');
      return '校验已完成，已登记复查。';
    },
    262000,
    32000,
  );
  let t = await createTestApp({ clock, realOpencode: true, env: model.env });
  const started = Date.now();
  try {
    await t.app.start(t.port);
    await t.call(updateSettingsOp, {
      'ai.contextEngine': true,
      'scheduler.maxConcurrentAttempts': 1,
      'ai.defaultModel': controlledModel,
      'ai.contextSummaryModel': managerModel,
    });
    const { project, repo } = await addProject(t, { files });
    dir = repo.path;
    const { id } = (
      await t.call(openDevelopmentConversationOp, {
        projectId: project.id,
        agentId: DevelopmentRole.Build,
        kind: DevelopmentWorkspaceKind.Direct,
        permissionMode: PermissionMode.Full,
      })
    ).body;
    const dataDir = t.dataDir;
    db = new DatabaseSync(join(dataDir, 'app.db'), { readOnly: true });
    const status = await send(t, id, goal, {
      target: probe.service,
      maxChecks: 2,
      expiresAt: start + 3600000,
      saveReceipt: true,
    });
    expect(model.errors.map((e) => (e instanceof Error ? e.name : 'endpoint'))).toEqual([]);
    expect(status, JSON.stringify({ calls, gen, verified: verified.size, problems: [...problems] })).toBe(
      AssistantTurnStatus.Completed,
    );
    expect(verified.size).toBe(length);
    expect(progressSteps).toBeGreaterThanOrEqual(100);
    expect(deliveredBytes).toBeGreaterThan(3000000);
    expect(gen).toBeGreaterThanOrEqual(5);
    expect(calls).toBeGreaterThanOrEqual(102);
    expect((await readFile(join(dir, 'result.txt'), 'utf8')).trim()).toBe(finish);
    expect((await t.call(getAssistantContextOp, { id })).body.compactionRequests).toBe(0);
    expect((await t.call(sessionRequestsOp, { id })).body.wait).toMatchObject({
      status: 'waiting',
      task: { id: probe.service.id, used: 1 },
    });
    await t.close();
    cold = true;
    wake = true;
    t = await createTestApp({ clock, realOpencode: true, env: model.env, dataDir });
    await t.app.start(t.port);
    const done = waitForEvent(
      t.app.events,
      ServerEventType.AssistantUpdated,
      (c) => c.id === id && !c.busy && c.usage.turns >= 2,
      40000,
    );
    for (let left = 60000; left > 0; left -= SCHEDULE_CHECK_INTERVAL_MS) {
      clock.advance(Math.min(left, SCHEDULE_CHECK_INTERVAL_MS));
      await t.app.services.schedules.settled();
    }
    await done;
    expect({ wakeSteps, receipts, errors: [...problems] }).toEqual({ wakeSteps: 3, receipts: 1, errors: [] });
    expect(probe.hits).toEqual([
      { path: '/ready', at: start },
      { path: '/ready', at: start + 60000 },
    ]);
    const saved = t.app.services.assistant.files(id);
    expect(saved).toHaveLength(1);
    const receipt = await readFile(join(t.app.services.assistant.filesDir(id), saved[0]?.path ?? ''), 'utf8');
    expect(JSON.parse(receipt)).toMatchObject({
      id: probe.service.id,
      state: 'success',
      http: 200,
      checkedAt: start + 60000,
    });
    expect((await t.call(sessionRequestsOp, { id })).body.wait).toBeNull();
    wake = false;
    expect(await send(t, id, '报告上次核验状态和仍生效的退款限制，不要再写。')).toBe(AssistantTurnStatus.Completed);
    expect(traces.at(-1)).toMatchObject({ cold: true });
    const detail = (await t.call(getAssistantContextOp, { id })).body;
    expect(detail.compactions + detail.compactionRequests).toBe(0);
    expect(detail.budget?.window?.generation).toBe(gen);
    expect(model.peak()).toBe(1);
    expect([...problems]).toEqual([]);
    expect(writes).toBe(1);
    expect(proof(received())).toBe(finish);
    expect(retired.size).toBeGreaterThan(90);
    expect(managerCalls).toBe(gen);
    expect(summarized).toEqual(retired);
    expect(handoffs.every((h) => h.applied)).toBe(true);
  } finally {
    if (process.env.AW_PRESSURE_EVIDENCE)
      await writeFile(
        process.env.AW_PRESSURE_EVIDENCE,
        JSON.stringify(
          {
            seed,
            elapsedMs: Date.now() - started,
            peak: model.peak(),
            managerCalls,
            handoffs,
            calls,
            gen,
            writes,
            receipts,
            wakeSteps,
            checks: probe.hits.length,
            verified: verified.size,
            sourceBytes: Buffer.byteLength(received()),
            progressSteps,
            deliveredBytes,
            deliveredProof: proof(received()),
            proof: finish,
            errors: [...problems],
            traces,
          },
          null,
          2,
        ),
      );
    db?.close();
    await t.close();
    await model.close();
    await probe.close();
  }
}, 480000);
