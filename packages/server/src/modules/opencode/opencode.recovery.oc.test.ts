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
import { controlledModel, handoffInput, startContinuityModel } from '../../../test/helpers/continuity-model.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

const overflow = {
  status: 400,
  message: "This model's maximum context length is 32000 tokens. Please reduce your input.",
  code: 'context_length_exceeded',
};
const clock = 'agent-workflow-app_get_current_time';
const list = 'agent-workflow-app_list_session_targets';
const cases = ['twice', 'auth', 'rate', 'write', 'interrupted', 'green', 'missing', 'continue'] as const;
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
      return JSON.stringify({
        handoff: '继续核对资料，检查先前的回执，绝不重复写入。' + (current.includes(marker) ? marker : ''),
      });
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
      const writes =
        which === 'write' || which === 'interrupted'
          ? (await readFile(join(root, which === 'write' ? 'count.txt' : 'interrupted.txt'), 'utf8')).split('receipt')
              .length - 1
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
      } else if (which === 'interrupted') {
        expect.soft(trace.at(-1)?.result, which).toBe(true);
        expect
          .soft({ status, retries, writes, step }, which)
          .toEqual({ status: AssistantTurnStatus.Completed, retries: 0, writes: 1, step: 4 });
      } else if (which === 'auth' || which === 'rate') {
        expect.soft(retries, which).toBe(0);
        expect.soft(step, which).toBeLessThanOrEqual(which === 'auth' ? 1 : 2);
        if (which === 'auth') expect.soft(status).toBe(AssistantTurnStatus.Failed);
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
