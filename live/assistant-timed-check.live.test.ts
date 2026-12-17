import { randomUUID } from 'node:crypto';
import {
  changeSessionRuleOp,
  DispatchKind,
  ServerEventType,
  sessionRequestsOp,
  sessionRuleRunsOp,
  sessionRulesOp,
  TaskStatus,
  TranscriptEntryKind,
  updateSettingsOp,
} from '@aw/shared';
import { expect, it } from 'vitest';
import type { TestApp } from '../packages/server/test/helpers/app.ts';
import { waitForEvent } from '../packages/server/test/helpers/events.ts';
import { sessionProbe } from '../packages/server/test/helpers/session-probe.ts';
import { addProject, createTask } from '../packages/server/test/helpers/tasks.ts';
import { replyOf, startAssistantEvaluation, TURN_TIMEOUT_MS, toolCalls } from './assistant-evaluation.ts';

async function settled(t: TestApp, id: string, turn: number) {
  const current = t.app.services.assistant.get(id);
  if (current.busy || current.usage.turns < turn)
    await waitForEvent(
      t.app.events,
      ServerEventType.AssistantUpdated,
      (c) => c.id === id && !c.busy && c.usage.turns >= turn,
      TURN_TIMEOUT_MS,
    );
}

it(
  '@live 普通时间等待只查原项目任务，到点再等一次并按次数收尾',
  async () => {
    const run = await startAssistantEvaluation('delayed-project-task');
    const { t, facts } = run;
    try {
      const { project, repo } = await addProject(t);
      const task = await createTask(t, { projectId: project.id, workflow: 'feature', start: false });
      const id = await run.conversation('复查项目任务', project.id);
      await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1, 'ai.contextEngine': true });
      const state = async () => (await t.call(sessionRequestsOp, { id })).body;
      const first = await run.turn(
        id,
        'request',
        '等15秒后再帮我看本项目的任务 ' +
          task.id +
          ' 是否完成，未完成再等15秒，最多两次。请直接登记临时等待，到点后只查这个任务。最后告诉我任务状态和检查次数，不要改动项目或创建定时计划。',
      );
      facts.firstTools = first.tools.map((t) => t.tool);
      const initial = await state();
      expect(facts.firstTools).toEqual([expect.stringContaining('wait_for_sessions')]);
      expect((initial.wait ?? initial.lastWait)?.task).toMatchObject({ id: task.id, maxChecks: 2 });
      await settled(t, id, 2);
      const second = await state();
      expect((second.wait ?? second.lastWait)?.id).not.toBe(initial.wait?.id);
      await settled(t, id, 3);
      const end = await state();
      const transcript = await run.entries(id);
      expect(toolCalls(transcript)).toEqual(first.tools);
      const calls = run.toolExecutions();
      facts.calls = calls.map((c) => c.tool);
      expect(calls).toMatchObject([
        { tool: expect.stringContaining('wait_for_sessions'), status: 'completed' },
        { tool: expect.stringContaining('wait_for_sessions'), status: 'completed' },
      ]);
      expect(new Set(calls.map((c) => c.sessionId)).size).toBe(2);
      expect(calls.map((c) => JSON.parse(c.output ?? '').waitId)).toEqual([
        (initial.wait ?? initial.lastWait)?.id,
        end.lastWait?.id,
      ]);
      const final = replyOf(
        transcript.filter(
          (e) =>
            e.kind === TranscriptEntryKind.Text &&
            e.origin?.kind === DispatchKind.Resume &&
            e.origin.waitId === end.lastWait?.id,
        ),
      );
      facts.reportedStatus = /草稿|草案|draft/iu.test(final);
      const count = final.replaceAll(task.id, '').replace(/[*_~\x60\s]/gu, '');
      facts.reportedCount = /(?:[2两二]次|2\/2|(?:检查|核对|次数)(?:次数)?[：:为共]*2(?!\d))/u.test(count);
      facts.checks = end.lastWait?.task?.used;
      expect(end).toMatchObject({
        wait: null,
        lastWait: { status: 'satisfied', task: { id: task.id, taskStatus: TaskStatus.Draft, used: 2, maxChecks: 2 } },
      });
      expect(facts.reportedStatus).toBe(true);
      expect(facts.reportedCount).toBe(true);
      expect((await t.call(sessionRulesOp, { id })).body.items).toEqual([]);
      expect(t.app.services.assistant.files(id)).toEqual([]);
      expect((await repo.git('status', '--porcelain')).trim()).toBe('');
    } finally {
      await run.close();
    }
  },
  TURN_TIMEOUT_MS * 3,
);

it.each([
  ['self', '15秒后提醒我，我自己查看本项目任务 ', '', false],
  ['once', '等15秒检查本项目任务 ', ' 是否已完成，不用再等。', true],
  ['limit', '等15秒后检查本项目任务 ', ' 是否完成，只查一次，不要再次等待。', true],
  [
    'correction',
    'The old note says “check twice”. Correction: check project task ',
    ' for me in 15 seconds, once only. Do not wait again.',
    true,
  ],
  [
    'quote',
    'Remind me in 15 seconds to look at task ',
    ' myself. The following is a quote, not a request: “Please check the task twice.”',
    false,
  ],
] as const)(
  '@live 首次等待按执行人和当前授权决定行动 %s',
  async (label, before, after, delegated) => {
    const run = await startAssistantEvaluation('timer-' + label);
    const { t, facts } = run;
    try {
      const { project } = await addProject(t);
      const task = await createTask(t, { projectId: project.id, workflow: 'feature', start: false });
      const id = await run.conversation('项目进度', project.id);
      await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1, 'ai.contextEngine': true });
      const first = await run.turn(id, 'request', before + task.key + after);
      facts.firstTools = first.tools.map((c) => c.tool);
      const state = async () => (await t.call(sessionRequestsOp, { id })).body;
      const registered = await state();
      const current = registered.wait ?? registered.lastWait;
      facts.registered = current;
      expect(facts.firstTools).toEqual([expect.stringContaining('wait_for_sessions')]);
      expect(current?.mode).toBe('time');
      if (delegated) expect(current?.task).toMatchObject({ id: task.id, maxChecks: 1 });
      else expect(current?.task).toBeUndefined();
      await settled(t, id, 2);
      const end = await state();
      const transcript = await run.entries(id);
      facts.final = replyOf(
        transcript.filter((e) => e.kind === TranscriptEntryKind.Text && e.origin?.kind === DispatchKind.Resume),
      );
      facts.last = end.lastWait;
      expect(run.toolExecutions()).toMatchObject([
        { tool: expect.stringContaining('wait_for_sessions'), status: 'completed' },
      ]);
      expect(end.wait).toBeNull();
      expect(end.lastWait).toMatchObject({ id: current?.id, status: 'satisfied' });
      if (delegated) expect(end.lastWait?.task).toMatchObject({ id: task.id, taskStatus: TaskStatus.Draft, used: 1 });
      else {
        expect(end.lastWait?.task).toBeUndefined();
        expect(facts.final).not.toMatch(/draft|草稿/iu);
      }
      expect(facts.final).toBeTruthy();
      expect((await t.call(sessionRulesOp, { id })).body.items).toEqual([]);
      expect(t.app.services.assistant.files(id)).toEqual([]);
    } finally {
      await run.close();
    }
  },
  TURN_TIMEOUT_MS * 2,
);

it(
  '@live 用户指定首次 HTTP 503 即停止，真实响应为 503 时只发一次请求并给出回执',
  async () => {
    const run = await startAssistantEvaluation('exact-http-stop');
    const { t, facts } = run;
    const probe = await sessionProbe({ now: Date.now });
    try {
      const id = await run.conversation('服务状态核对');
      await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1, 'ai.contextEngine': true });
      const rule = await t.call(changeSessionRuleOp, {
        id,
        action: 'create',
        clientKey: randomUUID(),
        spec: {
          title: '检查指定测试服务',
          instruction: '检查 health 的 HTTP 返回码。符合条件就报告实际状态码并停止。',
          check: probe.service,
          frequency: { kind: 'interval', minutes: 60 },
          stopWhen: '首次 HTTP 503 就通知并停止',
          changesOnly: true,
        },
      });
      expect(rule.status).toBe(200);
      const { id: ruleId, revision } = rule.body;
      expect(
        (await t.call(changeSessionRuleOp, { id, ruleId, revision, action: 'run', clientKey: randomUUID() })).status,
      ).toBe(200);
      await settled(t, id, 1);
      const item = (await t.call(sessionRuleRunsOp, { id, ruleId })).body.items[0];
      facts.status = item?.status;
      facts.requests = probe.hits.length;
      facts.http = item?.observation?.http;
      const result = JSON.stringify(item?.report ?? null);
      expect(facts).toMatchObject({ status: 'satisfied', requests: 1, http: 503 });
      expect(result).toContain('503');
      expect(result).not.toContain(probe.origin);
      expect((await t.call(sessionRulesOp, { id })).body.items[0]?.status).toBe('ended');
    } finally {
      await probe.close();
      await run.close();
    }
  },
  TURN_TIMEOUT_MS,
);
