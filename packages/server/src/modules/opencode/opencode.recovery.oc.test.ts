import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AssistantTurnStatus,
  DevelopmentRole,
  getAssistantContextOp,
  openDevelopmentConversationOp,
  PermissionMode,
  ServerEventType,
  sendAssistantMessageOp,
  updateSettingsOp,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { createTestApp } from '../../../test/helpers/app.ts';
import {
  controlledModel,
  handoffInput,
  handoffReply,
  startContinuityModel,
} from '../../../test/helpers/continuity-model.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

const overflow = {
  status: 400,
  message: "This model's maximum context length is 32000 tokens. Please reduce your input.",
  code: 'context_length_exceeded',
};
const clock = 'agent-workflow-app_get_current_time';
const list = 'agent-workflow-app_list_session_targets';
const cases = ['twice', 'auth', 'rate', 'write', 'unknown', 'interrupted', 'green', 'missing', 'continue'] as const;
it('@opencode K09/K11 拒绝复写，二次溢出停止，认证与限流单独处理，无进展最多一次恢复', async () => {
  const marker = randomUUID();
  let which: (typeof cases)[number] = 'twice',
    step = 0,
    root = '';
  const proof: unknown[] = [];
  let trace: {
    step: number;
    bytes: number;
    tools: number;
    tip: number;
    paired: boolean;
    result: boolean;
    readLoaded: boolean;
  }[] = [];
  const model = await startContinuityModel((body) => {
    const input = handoffInput(body);
    if (input) {
      const current = JSON.stringify(input);
      return handoffReply('继续核对资料，检查先前的回执，绝不重复写入。' + (current.includes(marker) ? marker : ''));
    }
    const text = JSON.stringify(body.messages);
    if (!body.tools?.length || !text.includes(marker)) return 'title';
    step++;
    const results = body.messages.filter((m) => m.role === 'tool');
    const tip = text.includes('3 steps')
      ? 3
      : text.includes('5 steps')
        ? 5
        : text.includes('One recovery step')
          ? 8
          : 0;
    trace.push({
      step,
      bytes: Buffer.byteLength(JSON.stringify(body)),
      tools: body.tools.length,
      readLoaded: body.tools.some((tool) => tool.function.name === 'read'),
      tip,
      paired: body.messages.flatMap((m) => m.tool_calls ?? []).length === results.length,
      result: JSON.stringify(results.at(-1) ?? null).includes(which === 'interrupted' ? 'receipt' : 'constellation'),
    });
    if (which === 'twice') return step <= 3 ? overflow : 'unexpected';
    if (which === 'auth') return { status: 401, message: 'Invalid authentication', code: 'invalid_api_key' };
    if (which === 'rate')
      return step === 1 ? { status: 429, message: 'Rate limited', code: 'rate_limit_exceeded' } : 'service available';
    if (which === 'unknown') {
      if (step === 1)
        return [
          { name: 'bash', args: { command: 'printf receipt >> pending.txt && exit 1', description: 'Append once' } },
        ];
      if (step <= 3) return overflow;
      return 'Bonjour.';
    }
    if (which === 'interrupted') {
      // 未确认结果也可发生在正常工具续发里，而非只在超窗恢复时。
      if (step === 1 || step === 2)
        return [
          {
            name: 'bash',
            args: {
              command: 'printf receipt >> interrupted.txt && exit 1',
              description: 'Append sample ' + step,
            },
          },
        ];
      if (step === 3) return [{ name: 'read', args: { filePath: join(root, 'interrupted.txt') } }];
      return '已核对原回执。';
    }
    if (which === 'write') {
      if (step === 2) return overflow;
      if (step === 1 || step === 3)
        return [{ name: 'bash', args: { command: 'printf receipt >> count.txt', description: 'Append test receipt' } }];
      return '核实结果，不重复写入。';
    }
    if (which === 'continue' && step === 9) return [{ name: 'read', args: { filePath: join(root, 'evidence.txt') } }];
    if (step >= 10) return '停止检查。';
    if (which === 'missing') return [{ name: 'read', args: { filePath: join(root, 'missing-' + step + '.txt') } }];
    return [{ name: step % 2 ? clock : list, args: {} }];
  }, 88000);
  const t = await createTestApp({ realOpencode: true, env: model.env });
  try {
    await t.app.start(t.port);
    await t.call(updateSettingsOp, {
      'ai.contextEngine': true,
      'scheduler.maxConcurrentAttempts': 1,
      'ai.defaultModel': controlledModel,
    });
    // 读取成功取得的是失败日志。文件中的状态不能把有效恢复步变成一次失败调用。
    const { project, repo } = await addProject(t, {
      files: { 'evidence.txt': '{"status":"failed","id":"constellation"}' },
    });
    root = repo.path;
    for (const scenario of cases) {
      which = scenario;
      step = 0;
      trace = [];
      const { id } = (
        await t.call(openDevelopmentConversationOp, {
          projectId: project.id,
          kind: 'direct',
          agentId: DevelopmentRole.Build,
          permissionMode: PermissionMode.Full,
        })
      ).body;
      const idle = waitForEvent(
        t.app.events,
        ServerEventType.AssistantUpdated,
        (c) => c.id === id && !c.busy && !!c.usage.latest,
        40000,
      );
      const response = await t.call(sendAssistantMessageOp, {
        id,
        text:
          '用 bash 只追加一次测试结果或读取证据，必要时用 get_current_time 和 list_session_targets 核对。' +
          marker +
          ' ' +
          which,
        context: { page: 'home', params: {} },
      });
      expect(response.status).toBe(200);
      const status = (await idle).usage.latest?.status;
      const { body } = await t.call(getAssistantContextOp, { id });
      const retries = body.management?.events.filter((e) => e.reason === 'overflow').length;
      const file = { write: 'count.txt', interrupted: 'interrupted.txt', unknown: 'pending.txt' };
      const writes =
        which === 'write' || which === 'interrupted' || which === 'unknown'
          ? (await readFile(join(root, file[which]), 'utf8')).split('receipt').length - 1
          : 0;
      proof.push({ which, step, status, retries, writes, trace, window: body.budget?.window });
      if (process.env.AW_RECOVERY_EVIDENCE)
        await writeFile(process.env.AW_RECOVERY_EVIDENCE, JSON.stringify(proof, null, 2));
      expect.soft(body.compactionRequests, which).toBe(0);
      expect
        .soft(
          trace.every((p) => p.paired),
          which,
        )
        .toBe(true);
      if (which === 'twice' || which === 'write') {
        expect.soft(retries, which).toBe(1);
        expect.soft(step, which).toBe(which === 'twice' ? 2 : 4);
        const i = which === 'twice' ? 1 : 2;
        expect.soft(trace[i]?.bytes ?? Infinity, which).toBeLessThan(trace[i - 1]?.bytes ?? 0);
        if (which === 'write') expect.soft(writes).toBe(1);
        else expect.soft(status).toBe(AssistantTurnStatus.Failed);
      } else if (which === 'unknown') {
        expect({ status, step, retries, writes }).toEqual({
          status: AssistantTurnStatus.Failed,
          step: 2,
          retries: 0,
          writes: 1,
        });
        expect(body.management?.events[0]?.reason).toBe('unsafe_replay');
        // 同一会话的新任务遇到完全相同的溢出。旧的不明写入仍可查，但不会在本次翻译中重放。
        const translated = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
        await t.call(sendAssistantMessageOp, {
          id,
          text: 'Translate hello into French. No tools. ' + marker,
          context: { page: 'home', params: {} },
        });
        const translation = (await translated).usage.latest?.status;
        proof.push({ which: 'translation', status: translation, step });
        expect(translation).toBe(AssistantTurnStatus.Completed);
        expect(step).toBe(4);
        expect(JSON.stringify(t.app.services.assistant.transcript(id, 0))).toContain('Bonjour.');
        expect((await t.call(getAssistantContextOp, { id })).body.management?.checkpoint?.unknown).toBe(1);
        expect(await readFile(join(root, 'pending.txt'), 'utf8')).toBe('receipt');
      } else if (which === 'interrupted') {
        expect.soft(trace.at(-1)?.result, which).toBe(true);
        expect
          .soft({ status, retries, writes, step }, which)
          .toEqual({ status: AssistantTurnStatus.Completed, retries: 0, writes: 1, step: 4 });
      } else if (which === 'auth' || which === 'rate') {
        expect
          .soft({ status, retries, step }, which)
          .toEqual(
            which === 'auth'
              ? { status: AssistantTurnStatus.Failed, retries: 0, step: 1 }
              : { status: AssistantTurnStatus.Completed, retries: 0, step: 2 },
          );
      } else {
        expect.soft(trace.map((x) => x.tip).filter(Boolean), which).toEqual([3, 5, 8]);
        expect.soft(trace[5]?.tools ?? Infinity, which).toBeLessThan(trace[0]?.tools ?? 0);
        if (which === 'continue') {
          expect.soft(trace.find((x) => x.step === 9)?.readLoaded).toBe(true);
          expect.soft(step).toBe(10);
          expect.soft(trace.at(-1)?.result).toBe(true);
          expect.soft(status).toBe(AssistantTurnStatus.Completed);
        } else {
          expect.soft(step, which).toBe(9);
          expect.soft(status, which).toBe(AssistantTurnStatus.Failed);
          expect.soft(body.budget?.window?.reason, which).toBe('no_progress');
        }
      }
    }
    expect(model.errors).toEqual([]);
  } finally {
    await t.close();
    await model.close();
  }
}, 150000);

it.each(['pressure', 'overflow', 'both', 'overload', 'stream'] as const)(
  '@opencode K05/K09 同轮长正文和四个短读取结果，%s 后根据实际可见事实收尾',
  async (mode) => {
    const goal = randomUUID();
    const facts = Array.from({ length: 4 }, () => 'fact-' + randomUUID());
    const visible = (data: unknown) => [...new Set(JSON.stringify(data).match(/fact-[\da-f-]{36}/gu))];
    const packets: { bytes: number; facts: string[]; rejected: boolean }[] = [];
    const business: { facts: string[]; bytes: number; handoff: boolean }[] = [];
    const inputs = [18000, 60000, 110000, 180000];
    const narrative = (i: number) => ('batch-' + i + ' ').padEnd(mode === 'pressure' ? 120000 : 110000, 'list ');
    let root = '';
    const model = await startContinuityModel(
      (body) => {
        const input = handoffInput(body);
        const bytes = Buffer.byteLength(JSON.stringify(body));
        if (input) {
          const rejected = mode === 'both' && business.length === 5 && !packets.some((p) => p.rejected);
          packets.push({ bytes, facts: visible(input), rejected });
          if (rejected) return overflow;
          return handoffReply(
            'Evidence for ' + (JSON.stringify(input).includes(goal) ? goal : '') + ': ' + visible(input).join(','),
          );
        }
        const raw = JSON.stringify(body);
        if (!body.tools?.length || !raw.includes(goal)) return 'title';
        const index = business.length;
        business.push({ bytes, facts: visible(body), handoff: raw.includes('Evidence for ') });
        const count = inputs[index];
        if (count)
          return {
            text: narrative(index),
            calls: [{ name: 'read', args: { filePath: join(root, 'case' + index + '.txt') } }],
            ...(mode === 'pressure' && { usage: { input: count, output: 22000 } }),
          };
        if (mode === 'stream' && index === 4) return { streamError: 'Overloaded' };
        if (mode !== 'pressure' && index === 4)
          return mode === 'overload'
            ? { status: 503, message: 'Provider is overloaded', code: 'overloaded' }
            : overflow;
        return 'Result ' + visible(body).join(',');
      },
      262000,
      32000,
    );
    const t = await createTestApp({ realOpencode: true, env: model.env });
    try {
      await t.app.start(t.port);
      await t.call(updateSettingsOp, {
        'ai.contextEngine': true,
        'ai.defaultModel': controlledModel,
        'scheduler.maxConcurrentAttempts': 1,
      });
      const { project, repo } = await addProject(t, {
        files: Object.fromEntries(facts.map((value, i) => ['case' + i + '.txt', value])),
      });
      root = repo.path;
      const { id } = (
        await t.call(openDevelopmentConversationOp, {
          projectId: project.id,
          kind: 'direct',
          agentId: DevelopmentRole.Build,
          permissionMode: PermissionMode.Full,
        })
      ).body;
      const idle = waitForEvent(
        t.app.events,
        ServerEventType.AssistantUpdated,
        (c) => c.id === id && !c.busy && !!c.usage.latest,
        40000,
      );
      expect(
        (
          await t.call(sendAssistantMessageOp, {
            id,
            text: 'Read case0.txt through case3.txt in order and report all four facts. ' + goal,
            context: { page: 'home', params: {} },
          })
        ).status,
      ).toBe(200);
      const status = (await idle).usage.latest?.status;
      const { body } = await t.call(getAssistantContextOp, { id });
      if (process.env.AW_RECOVERY_EVIDENCE)
        await writeFile(
          process.env.AW_RECOVERY_EVIDENCE + '.' + mode + '.json',
          JSON.stringify({ mode, status, facts, packets, business, budget: body.budget, peak: model.peak() }, null, 2),
        );
      expect(status).toBe(AssistantTurnStatus.Completed);
      expect(business).toHaveLength(mode === 'pressure' ? 5 : 6);
      expect(business.at(-1)).toMatchObject({ handoff: true, facts });
      expect(visible(body.summary?.summaryText)).toEqual(facts);
      expect(packets.some((p) => !p.rejected && p.facts.length === facts.length)).toBe(true);
      expect(JSON.stringify(t.app.services.assistant.transcript(id, 0))).toContain('Result ' + facts.join(','));
      expect(JSON.stringify(model.requests.at(-1))).not.toContain(narrative(0));
      expect(model.peak()).toBe(1);
      expect(body.compactionRequests).toBe(0);
      expect(model.errors).toEqual([]);
      if (mode === 'overload' || mode === 'stream') {
        expect(packets).toHaveLength(1);
        expect(business[4]).toEqual(business[5]);
        expect(body.management?.checkpoint?.generation).toBe(1);
        expect(body.management?.events.filter((e) => e.status === 'applied')).toHaveLength(1);
      }
      if (mode === 'both') {
        const rejected = packets.findIndex((p) => p.rejected);
        expect(rejected).toBeGreaterThanOrEqual(0);
        expect(packets[rejected + 1]?.bytes).toBeLessThan(packets[rejected]?.bytes ?? 0);
      }
    } finally {
      await t.close();
      await model.close();
    }
  },
  100000,
);
