import {
  AssistantPage,
  createAssistantContinuationOp,
  createConversationOp,
  createSkillOp,
  ServerEventType,
  sendAssistantMessageOp,
} from '@aw/shared';
import { expect, it, vi } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';

it('续接与必读包共用同一次模型和工具估算', async () => {
  const t = await createTestApp();
  try {
    const model = 'opencode/fake-model';
    const { body: skill } = await t.call(createSkillOp, {
      source: '---\nname: handoff-skill\ndescription: 必读检查\n---\nHANDOFF_REQUIRED_END',
    });
    const { body: source } = await t.call(createConversationOp, { modelPreference: { model, variant: null } });
    const send = async (id: string, text: string, skillIds: string[] = []) => {
      const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
      const result = await t.call(sendAssistantMessageOp, {
        id,
        text,
        context: { page: AssistantPage.Home, params: {} },
        skillIds,
      });
      expect(result.status).toBe(200);
      await idle;
    };
    t.fake.enqueue(script().text('已确认 T-8812'));
    await send(source.id, '请复核');
    const { body: child } = await t.call(createAssistantContinuationOp, {
      id: source.id,
      requestId: crypto.randomUUID(),
      attachmentIds: [],
    });
    const physical = vi.spyOn(t.fake, 'sessionRules');
    const models = vi.spyOn(t.fake, 'listModels');
    const catalog = vi.spyOn(t.fake, 'nativeToolSizes');
    await send(child.id, '继续复核', [skill.id]);
    expect(t.fake.prompts.at(-1)?.text).toContain('T-8812');
    expect(t.fake.prompts.at(-1)?.system).toContain('HANDOFF_REQUIRED_END');
    expect(physical).toHaveBeenCalledTimes(1);
    expect(models).toHaveBeenCalledTimes(1);
    expect(catalog).toHaveBeenCalledTimes(1);
  } finally {
    await t.close();
  }
});
