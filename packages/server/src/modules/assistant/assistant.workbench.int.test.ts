import {
  AssistantPage,
  abortAssistantOp,
  createConversationOp,
  deleteConversationOp,
  ErrorCode,
  getConversationOp,
  getSettingsOp,
  ServerEventType,
  searchConversationsOp,
  sendAssistantMessageOp,
  updateConversationOp,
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
});
afterEach(() => t.close());
const first = { model: 'opencode/fake-model', variant: 'deep' };
const second = { model: 'opencode/fake-model-2', variant: null };
const send = (id: string, text: string) =>
  t.call(sendAssistantMessageOp, { id, text, context: { page: AssistantPage.Home, params: {} } });
const get = async (id: string) => (await t.call(getConversationOp, { id })).body;

it('准备首条消息期间改名，自动标题不覆盖手动标题', async () => {
  const { id } = (await t.call(createConversationOp, {})).body;
  const create = t.fake.createSession.bind(t.fake);
  vi.spyOn(t.fake, 'createSession').mockImplementationOnce(async (input) => {
    expect((await t.call(updateConversationOp, { id, title: '手动标题' })).status).toBe(200);
    return create(input);
  });
  expect((await send(id, '首条消息')).status).toBe(200);
  await t.fake.settled();
  expect((await get(id)).title).toBe('手动标题');
});

it('按入队时的选择派发，切换只改变这个对话的下一轮，模型移除后不改发', async () => {
  await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1 });
  const other = (await t.call(createConversationOp, {})).body.id;
  const id = (await t.call(createConversationOp, { modelPreference: first })).body.id;
  t.fake.enqueue(script().text('占用额度').hang());
  const active = waitForEvent(
    t.app.events,
    ServerEventType.AssistantTranscript,
    (event) => event.conversationId === other && event.entries.some((e) => e.kind === 'text'),
  );
  await send(other, '开始');
  await active;
  expect((await send(id, '排队')).body).toMatchObject({ queuePosition: 1, title: '排队' });
  await t.call(updateConversationOp, { id, modelPreference: second });
  const end = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
  await t.call(abortAssistantOp, { id: other });
  expect((await end).usage.latest).toMatchObject(first);
  expect(t.fake.prompts.at(-1)).toMatchObject({
    model: { providerId: 'opencode', modelId: 'fake-model' },
    efforts: [first],
  });
  await send(id, '下一条');
  await t.fake.settled();
  expect((await get(id)).usage.latest).toMatchObject(second);
  expect((await get(other)).modelPreference).toBeNull();
  expect((await t.call(getSettingsOp, {})).body['ai.defaultModel']).toBeNull();
  t.fake.models.pop();
  expect((await send(id, '失效')).status).toBe(409);
  expect((await get(id)).busy).toBe(false);
  expect(t.fake.prompts.at(-1)?.text).toMatch(/^下一条\n\n<turn_context>/);
  await t.call(updateConversationOp, { id, modelPreference: null });
  expect((await send(id, '重新选择')).status).toBe(200);
  await t.fake.settled();
});

it('跨页检索合并后的可见消息；改名、置顶、归档、恢复和删除跨重启持久化', async () => {
  const id = (await t.call(createConversationOp, { modelPreference: first })).body.id;
  for (let i = 0; i < 18; i++) {
    t.fake.enqueue(script().text(`回答${i}${'字'.repeat(24000)}标记%_`));
    await send(id, `问题${i}标记%_`);
    await t.fake.settled();
  }
  const query = async (q: string, offset = 0) => (await t.call(searchConversationsOp, { q, offset })).body;
  await t.call(updateConversationOp, { id, title: '方案二', pinned: true, archived: true });
  expect((await query('方案二')).items).toEqual([{ id, seq: null, partId: null, snippet: '方案二' }]);
  const page = await query('标记%_');
  expect(page.nextOffset).toBe(30);
  expect(page.items[0]).toMatchObject({ id, snippet: `${'字'.repeat(30)}标记%_` });
  expect((await query('标记%_', 30)).items).toHaveLength(6);
  const { dataDir, fake } = t;
  await t.close();
  t = await createTestApp({ dataDir, fake });
  expect(await get(id)).toMatchObject({ title: '方案二', pinned: true, archived: true, modelPreference: first });
  expect((await t.call(updateConversationOp, { id, archived: false })).body).toMatchObject({
    archived: false,
    pinned: true,
  });
  await send(id, '后续');
  await t.fake.settled();
  expect((await query('后续')).items).toHaveLength(1);
  expect((await query('标记%_', 30)).items).toHaveLength(6);
  await t.call(deleteConversationOp, { id });
  expect((await query('标记%_')).items).toEqual([]);
  expect(
    (await t.request({ method: 'PATCH', url: `/assistant/conversations/${id}`, payload: { title: '改名' } })).json(),
  ).toMatchObject({ error: { code: ErrorCode.AssistantConversationNotFound } });
});

it('绑定项目不改变通用助手运行目录。全局模型或档位不再可用时要求重选', async () => {
  const { project } = await addProject(t);
  const id = (await t.call(createConversationOp, { projectId: project.id })).body.id;
  const onlyInRepo = { providerId: 'local', modelId: 'repo', name: 'Repo', contextLimit: null };
  t.fake.projectModels.set(project.repoPath, [onlyInRepo]);
  await t.call(updateSettingsOp, { 'ai.defaultModel': 'local/repo' });
  expect((await send(id, '项目独有模型')).body).toMatchObject({ error: { code: ErrorCode.AssistantModelUnavailable } });
  expect(t.fake.prompts).toHaveLength(0);
  expect.soft((await get(id)).title).toBe('');
  expect.soft((await t.call(searchConversationsOp, { q: '项目独有模型', offset: 0 })).body.items).toEqual([]);
  await t.call(updateSettingsOp, { 'ai.defaultModel': first.model, 'ai.defaultEffort': first });
  expect((await send(id, '全局模型')).status).toBe(200);
  await t.fake.settled();
  expect((await get(id)).title).toBe('全局模型');
  expect((await get(id)).usage.latest).toMatchObject(first);
  expect(t.fake.prompts.at(-1)?.directory).toBe(t.app.services.assistant.filesDir(id));
  t.fake.models[0]?.variants?.splice(0);
  expect((await send(id, '原强度已移除')).body).toMatchObject({ error: { code: ErrorCode.AssistantModelUnavailable } });
  await t.call(updateConversationOp, { id, modelPreference: second });
  expect((await send(id, '单独调整会话模型')).status).toBe(200);
  await t.fake.settled();
  expect((await get(id)).usage.latest).toMatchObject(second);
  expect(t.fake.prompts).toHaveLength(2);
});
