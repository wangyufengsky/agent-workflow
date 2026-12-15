import { randomUUID } from 'node:crypto';
import {
  AutomationAction,
  changeAssistantAutomationOp,
  changeSessionRequestOp,
  contactSessionOp,
  createConversationOp,
  grantSessionAccessOp,
  ServerEventType,
  sessionAccessOp,
  sessionRequestOp,
  updateSettingsOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

let t: TestApp;
beforeEach(async () => {
  t = await createTestApp();
  await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1 });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await t.close();
});

it.each(['limit', 'unknown', 'below'] as const)(
  '自动协作按每轮报告核算费用，在轮数和费用较早耗尽时停下（%s）',
  async (mode) => {
    const { project } = await addProject(t);
    const id = (await t.call(createConversationOp, { title: '来源' })).body.id;
    const targetId = (await t.call(createConversationOp, { title: '目标', projectId: project.id })).body.id;
    await t.call(changeAssistantAutomationOp, { id, action: AutomationAction.Pause, generation: 0 });
    const grant = await t.call(grantSessionAccessOp, { id, projectId: project.id, targetId, costLimitUsd: 0.05 });
    const end = (owner: string) =>
      waitForEvent(
        t.app.events,
        ServerEventType.AssistantUpdated,
        (c) => c.id === owner && !c.busy && c.usage.turns > 0,
      );
    const targetDone = end(targetId);
    const prompt = t.fake.promptAssistant.bind(t.fake);
    const calls = vi.spyOn(t.fake, 'promptAssistant').mockImplementationOnce((input) => {
      if (mode === 'unknown')
        return {
          accepted: Promise.resolve(),
          started: Promise.resolve(),
          isRunning: async () => false,
          completed: Promise.resolve({ error: undefined }),
        };
      const { replyTo } = JSON.parse(input.text);
      t.fake.enqueue(
        script()
          .callAppTool('reply_session', { replyTo, kind: 'answer', text: '确认' })
          .usage(42, 7, mode === 'limit' ? 0.05 : 0.01),
      );
      return prompt(input);
    });
    const job = await t.call(contactSessionOp, {
      id,
      grantId: grant.body.id,
      clientKey: randomUUID(),
      goal: '核查',
      expected: '结果',
    });
    await targetDone;
    const requestId = job.body.id;
    const detail = async () => (await t.call(sessionRequestOp, { id, requestId })).body;
    const held = mode !== 'below';
    expect(await detail()).toMatchObject({
      autoTurns: 1,
      turnLimit: 12,
      costLimitUsd: 0.05,
      reportedCostUsd: mode === 'unknown' ? null : mode === 'limit' ? 0.05 : 0.01,
      unknownCostTurns: mode === 'unknown' ? 1 : 0,
      budgetHeld: held,
    });
    expect(t.app.services.assistant.get(id).activity?.needsAttention ?? false).toBe(held);
    await t.call(updateSettingsOp, { 'network.offline': true });
    expect(await detail()).toMatchObject({
      reportedCostUsd: null,
      costLimitUsd: null,
      budgetHeld: held,
      costHeld: held,
      autoTurns: 1,
      tokensOutput: mode === 'unknown' ? null : 7,
    });
    expect((await t.call(sessionAccessOp, { id })).body.items[0]?.costLimitUsd).toBeUndefined();
    const userDone = end(id);
    t.fake.enqueue(script().text('一次汇总').usage(15, 3, 0.02));
    await t.call(changeAssistantAutomationOp, { id, action: AutomationAction.Resume, generation: 0 });
    if (held) {
      await t.fake.settled();
      expect(calls).toHaveBeenCalledTimes(1);
      const extension = { id, requestId, action: 'extend', clientKey: randomUUID() } as const;
      expect((await t.call(changeSessionRequestOp, extension)).status).toBe(200);
      expect((await t.call(changeSessionRequestOp, extension)).status).toBe(200);
    }
    await userDone;
    expect((await detail()).reportedCostUsd).toBeNull();
    await t.call(updateSettingsOp, { 'network.offline': false });
    const after = await detail();
    expect(after.costLimitUsd).toBe(0.05);
    expect(after.autoTurns).toBe(2);
    expect(after.reportedCostUsd).toBeCloseTo(mode === 'limit' ? 0.07 : mode === 'unknown' ? 0.02 : 0.03);
    expect(after.unknownCostTurns).toBe(mode === 'unknown' ? 1 : 0);
    expect(calls).toHaveBeenCalledTimes(2);
  },
);
