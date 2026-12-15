import { randomUUID } from 'node:crypto';
import {
  AutomationAction,
  changeAssistantAutomationOp,
  contactSessionOp,
  createConversationOp,
  grantSessionAccessOp,
  MCP_ASSISTANT_TOOL_PREFIX as prefix,
  ServerEventType,
  sessionRequestOp,
  sessionRequestsOp,
  AssistantToolName as Tool,
  updateSettingsOp,
  waitForSessionOp,
} from '@aw/shared';
import { expect, it, vi } from 'vitest';
import { createTestApp } from '../../../test/helpers/app.ts';
import { testCipher } from '../../../test/helpers/cipher.ts';
import { controlledModel, startContinuityModel } from '../../../test/helpers/continuity-model.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

const call = (name: string, args: Record<string, unknown>) => ({ name: prefix + name, args });
it('@opencode 受限来信仅能转问指定的授权，单槽内逐级答复，共用根请求额度', async () => {
  const value = 'refund_key_' + randomUUID().slice(0, 8);
  const events: string[] = [];
  const model = await startContinuityModel(({ messages }) => {
    const text = String(messages.findLast((m) => m.role === 'user')?.content);
    const receipts = messages.filter((m) => m.role === 'tool').map((m) => String(m.content));
    if (receipts.at(-1)?.includes('"received"') || receipts.at(-1)?.includes('"waitId"') || receipts.length > 3)
      return '本轮结束';
    const replyTo = text.match(/"replyTo"\s*:\s*"([^"]+)"/)?.[1];
    if (replyTo && text.includes(value)) {
      events.push(text.includes('"resume":') ? 'relay' : 'answer');
      return [call(Tool.ReplySession, { replyTo, kind: 'answer', text: value })];
    }
    if (replyTo) {
      if (!receipts.length) return [call(Tool.SessionTargets, {})];
      const grantId = receipts[0]?.match(/"grantId"\s*:\s*"([^"]+)"/)?.[1];
      if (receipts.length === 1 && grantId) {
        events.push('ask');
        return [call(Tool.ContactSession, { grantId, goal: '核对公共组件决定', expected: '字段' })];
      }
      const requestId = receipts[1]?.match(/"requestId"\s*:\s*"([^"]+)"/)?.[1];
      if (receipts.length === 2 && requestId) {
        events.push('wait');
        return [
          call(Tool.SessionWait, {
            members: [requestId],
            mode: 'all',
            reason: '等待公共组件',
            resumeInstruction: '答复新订单',
          }),
        ];
      }
      return '无可用依据';
    }
    if (text.includes(value)) events.push('complete');
    return '已汇总';
  });
  const t = await createTestApp({ realOpencode: true, cipher: testCipher, env: model.env });
  try {
    await t.app.start(t.port);
    await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1, 'ai.defaultModel': controlledModel });
    const create = async (title: string, files?: Record<string, string>) => {
      const { project } = await addProject(t, files ? { files } : {});
      return (await t.call(createConversationOp, { projectId: project.id, title })).body;
    };
    const a = await create('新订单');
    const b = await create('旧订单');
    const c = await create('组件', { 'key.txt': value });
    const quiet = await t.call(changeAssistantAutomationOp, {
      id: b.id,
      action: AutomationAction.Pause,
      generation: 0,
    });
    expect(quiet.status).toBe(200);
    const grant = async (
      id: string,
      targetId: string,
      projectId: string | null,
      paths: string[] = [],
      relayGrantIds: string[] = [],
    ) => {
      if (!projectId) throw new Error('Missing project');
      const result = await t.call(grantSessionAccessOp, {
        id,
        targetId,
        projectId,
        paths,
        returnPaths: paths,
        relayGrantIds,
        costLimitUsd: paths.length ? 0.05 : 0.1,
      });
      expect(result.status).toBe(201);
      return result.body.id;
    };
    const unrelated = await grant(b.id, a.id, a.projectId);
    const allowed = await grant(b.id, c.id, c.projectId, ['key.txt']);
    const grantId = await grant(a.id, b.id, b.projectId, [], [allowed]);
    const job = await t.call(contactSessionOp, {
      id: a.id,
      grantId,
      clientKey: randomUUID(),
      goal: '核对旧订单',
      expected: '确认字段',
    });
    expect(job.status).toBe(201);
    const wait = await t.call(waitForSessionOp, {
      id: a.id,
      clientKey: randomUUID(),
      mode: 'all',
      members: [job.body.id],
      reason: '等答复',
      resumeInstruction: '汇总',
    });
    expect(wait.status).toBe(201);
    const spy = vi.spyOn(t.app.services.opencode, 'promptAssistant');
    const done = waitForEvent(
      t.app.events,
      ServerEventType.AssistantUpdated,
      (chat) => chat.id === a.id && !chat.busy && chat.usage.turns > 0,
      60000,
    );
    await t.call(changeAssistantAutomationOp, { id: b.id, action: AutomationAction.Resume, generation: 0 });
    await done;
    expect(model.errors).toEqual([]);
    expect(events).toEqual(['ask', 'wait', 'answer', 'relay', 'complete']);
    const input = JSON.stringify(model.requests);
    expect(input).toContain(allowed);
    expect(input).not.toContain(unrelated);
    const prompts = spy.mock.calls.map(([call]) => call);
    expect(prompts).toHaveLength(4);
    expect(new Set(prompts.map((p) => p.sessionId)).size).toBe(4);
    expect(prompts.at(-1)?.text).toContain(value);
    const child = (await t.call(sessionRequestsOp, { id: c.id })).body.items[0];
    expect(child).toMatchObject({ rootId: job.body.id, status: 'answered' });
    const detail = (await t.call(sessionRequestOp, { id: a.id, requestId: job.body.id })).body;
    expect(detail).toMatchObject({
      autoTurns: 4,
      unknownTurns: 0,
      status: 'answered',
      costLimitUsd: 0.05,
      unknownCostTurns: 0,
      reportedCostUsd: 0,
    });
    expect(detail.messages.at(-1)?.text).toBe(value);
    expect(detail.participants.sort()).toEqual([a.id, b.id, c.id].sort());
  } finally {
    vi.restoreAllMocks();
    await t.close();
    await model.close();
  }
});
