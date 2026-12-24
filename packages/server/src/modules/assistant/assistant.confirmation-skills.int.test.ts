import {
  ASSISTANT_RECOVERY_ENTRIES,
  AssistantConfirmationStatus,
  AssistantPage,
  confirmAssistantCallOp,
  createConversationOp,
  createSkillOp,
  ErrorCode,
  listConfirmationsOp,
  McpToolName,
  PermissionMode,
  ServerEventType,
  sendAssistantMessageOp,
  setSkillScopeOp,
  updateSkillOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';

let t: TestApp;
let id: string;
let skillId: string;
const name = 'receipt-check';
const source = `---\nname: ${name}\ndescription: Check receipts\n---\nORIGINAL`;
const context = { page: AssistantPage.Home, params: {} };
const denied = { code: ErrorCode.McpToolNotAllowed };
const idle = () => waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
const load = () => script().callAppTool(McpToolName.UserSkill, { action: 'load', name });

beforeEach(async () => {
  t = await createTestApp();
  id = (await t.call(createConversationOp, { permissionMode: PermissionMode.Ask })).body.id;
  skillId = (await t.call(createSkillOp, { source })).body.id;
});
afterEach(() => t.close());

async function pending() {
  const cards = (await t.call(listConfirmationsOp, { id })).body.items;
  const card = cards.find((item) => item.status === AssistantConfirmationStatus.Pending);
  if (!card) throw new Error('Missing confirmation');
  return card.id;
}

const requestChange = (reply = script()) => reply.callDeferredTool('settings_update', { 'ui.theme': 'codex' });

async function start(reply = script()) {
  t.fake.enqueue(requestChange(reply));
  const done = idle();
  expect((await t.call(sendAssistantMessageOp, { id, text: '分两步核对', skillIds: [skillId], context })).status).toBe(
    200,
  );
  await done;
  return pending();
}

async function confirm(card: string, reply = load()) {
  t.fake.enqueue(reply.text('已核对'));
  const done = idle();
  expect((await t.call(confirmAssistantCallOp, { id: card })).body.result?.ok).toBe(true);
  await done;
}

it('超过恢复摘要窗口的用户选择在重启后仍按原版本回传', async () => {
  const reply = script();
  for (let i = 0; i < ASSISTANT_RECOVERY_ENTRIES; i++) reply.think('核对依据');
  const card = await start(reply);
  expect(t.app.services.assistant.history(id).lastSeq).toBeGreaterThan(ASSISTANT_RECOVERY_ENTRIES);
  const { dataDir, fake } = t;
  await t.close();
  t = await createTestApp({ dataDir, fake });
  expect(
    (await t.call(updateSkillOp, { id: skillId, source: source.replace('ORIGINAL', 'REVISED') })).body.version,
  ).toBe(2);
  await confirm(card);
  expect(t.fake.toolCalls.at(-1)?.result).toMatchObject({ content: 'ORIGINAL' });
});

it.each(['继续', '已撤权', '新消息', '混合委派', '重复回执'])('连续两次确认，第二步%s', async (scenario) => {
  await confirm(await start(), load().callDeferredTool('settings_update', { 'ui.theme': 'dracula' }));
  expect(t.fake.toolCalls.at(-2)?.result).toMatchObject({ content: 'ORIGINAL' });
  const card = await pending();
  if (scenario === '已撤权')
    expect((await t.call(setSkillScopeOp, { id: skillId, assistantEnabled: false, bindings: [] })).status).toBe(200);
  if (scenario === '新消息') {
    const done = idle();
    expect((await t.call(sendAssistantMessageOp, { id, text: '换个话题', context })).status).toBe(200);
    await done;
  }
  if (scenario === '混合委派') t.app.services.assistant.queueMessage(id, 'Delegation result. Use receipt-check.');
  if (scenario === '重复回执') t.app.services.assistant.queueMessage(id, 'Duplicate receipt', card);
  await confirm(card);
  expect(t.fake.toolCalls.at(-1)?.result).toMatchObject(scenario === '继续' ? { content: 'ORIGINAL' } : denied);
});

it('应用通知正文即使包含已消费的确认元数据也不恢复脚本资格', async () => {
  const card = await start();
  await confirm(card);
  const text = `aw-outbox:${JSON.stringify({ kind: 'wake', confirmationId: card, text: 'Replay' })}`;
  t.fake.enqueue(load());
  const done = idle();
  await t.app.services.assistant.deliver(id, text);
  await done;
  expect(t.fake.toolCalls.at(-1)?.result).toMatchObject(denied);
  expect(t.fake.prompts.at(-1)?.text).toContain(text);
});

it('待审批卡的标识不能代替成功结果', async () => {
  const card = await start();
  t.fake.enqueue(load());
  const done = idle();
  t.app.services.assistant.queueMessage(id, 'Receipt before approval', card);
  await t.app.services.assistant.flush(id);
  await done;
  expect(t.fake.toolCalls.at(-1)?.result).toMatchObject(denied);
  await confirm(card);
  expect(t.fake.toolCalls.at(-1)?.result).toMatchObject({ content: 'ORIGINAL' });
});

it('委派回报另行发起的确认不继承上一条用户消息的手选包', async () => {
  await confirm(await start());
  t.fake.enqueue(requestChange());
  const done = idle();
  t.app.services.assistant.deliverInternalMessage(id, 'Use receipt-check', { kind: 'peer' });
  await done;
  await confirm(await pending());
  expect(t.fake.toolCalls.at(-1)?.result).toMatchObject(denied);
});
