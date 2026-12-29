import {
  cancelAssistantCallOp,
  cancelSessionWaitOp,
  createConversationOp,
  deleteConversationOp,
  deleteSessionScheduleOp,
  ErrorCode,
  listConfirmationsOp,
  listSessionTimersOp,
  MCP_SESSION_ARG,
  RuntimeStatus,
  SCHEDULE_CHECK_INTERVAL_MS,
  ServerEventType,
  sendAssistantMessageOp,
  sessionScheduleSchema,
  AssistantToolName as Tool,
  TranscriptEntryKind,
  TranscriptSystemEvent,
  updateConversationOp,
  updateSessionScheduleOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { callDeferredTool, runDeferredTool } from '../../../test/helpers/assistant-tools.ts';
import { createFakeClock, type FakeClock } from '../../../test/helpers/clock.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { callTool, connectMcp } from '../../../test/helpers/mcp.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

let t: TestApp;
let clock: FakeClock;
let id: string;
const minute = 60000;
const watch = { delaySeconds: 5, reason: 'check build' };
const schedule = { title: 'watch tests', prompt: 'check CI', kind: 'interval', spec: '1' };
const send = async (text: string, conversation = id) => {
  const r = await t.call(sendAssistantMessageOp, { id: conversation, text, context: { page: 'home', params: {} } });
  expect(r.status).toBe(200);
};
async function waitTool(
  name: typeof Tool.SessionWait | typeof Tool.SessionWaitCancel,
  args: Record<string, unknown>,
  conversation = id,
) {
  const client = await connectMcp(t.assistantMcpUrl, t.app.assistantMcpToken);
  try {
    const sessionId = t.app.services.assistant.contextSource(conversation).sessionId;
    return await callTool(client, name, { ...args, [MCP_SESSION_ARG]: sessionId });
  } finally {
    await client.close();
  }
}
async function callInActiveTurn(name: string, args: Record<string, unknown>) {
  const sessionId = t.app.services.assistant.contextSource(id).sessionId;
  if (!sessionId || !t.app.services.assistant.get(id).busy) throw new Error('Expected a running assistant turn');
  const client = await connectMcp(t.assistantMcpUrl, t.app.assistantMcpToken);
  try {
    return await callDeferredTool(client, sessionId, name, args);
  } finally {
    await client.close();
  }
}
async function completeFirstTurn() {
  await send('开始');
  await t.fake.settled();
}
/** 用一个回合连续操作多张卡片或同一计划，避免额外用户发言取消等待或改变回传次数。 */
async function holdFirstTurn() {
  t.fake.enqueue(script().retry('still active'));
  await send('开始');
}
async function releaseTurn() {
  t.fake.recoverModel();
  await t.fake.settled();
}
const list = async (conversationId?: string) => (await t.call(listSessionTimersOp, { conversationId })).body;
async function tick(ms: number) {
  let left = ms;
  do {
    const step = Math.min(SCHEDULE_CHECK_INTERVAL_MS, left);
    clock.advance(step);
    await t.app.services.assistant.timers.timer.settled();
    left -= step;
  } while (left > 0);
}
async function wake(ms: number) {
  await tick(ms);
  await t.fake.settled();
}
async function restart(elapsed = 0) {
  const { dataDir, fake } = t;
  await t.close();
  clock = createFakeClock(clock.now() + elapsed);
  t = await createTestApp({ dataDir, fake, clock });
}
beforeEach(async () => {
  clock = createFakeClock();
  t = await createTestApp({ clock });
  id = (await t.call(createConversationOp, {})).body.id;
});
afterEach(async () => {
  await t.close();
});

it('等待替换旧记录，免确认唤醒同一个空闲会话，完成后不再发送', async () => {
  await completeFirstTurn();
  const first = await waitTool(Tool.SessionWait, { ...watch, delaySeconds: 6 });
  const second = await waitTool(Tool.SessionWait, watch);
  expect(second.body).toMatchObject({
    waitId: expect.any(String),
    wakeAt: clock.now() + 5000,
    instruction: expect.stringContaining('End this turn'),
  });
  expect((await waitTool(Tool.SessionWaitCancel, { waitId: first.body.waitId })).body).toEqual({ cancelled: false });
  expect((await list(id)).waits).toMatchObject([{ id: second.body.waitId, reason: watch.reason }]);
  await wake(4999);
  expect(t.fake.prompts).toHaveLength(1);
  t.fake.enqueue(script().callDeferredTool('ssh_list_servers', {}));
  await wake(1);
  expect(t.fake.toolCalls.at(-1)?.isError).toBe(true);
  expect(t.fake.prompts.at(-1)).toMatchObject({
    sessionId: t.fake.prompts[0]?.sessionId,
    text: expect.stringContaining('[Wait elapsed] check build. Resume your previous task.'),
  });
  expect(t.app.services.assistant.get(id).usage.latest?.source).toBe('app');
  await wake(minute);
  expect(t.fake.prompts).toHaveLength(2);
  expect((await list()).waits).toEqual([]);
});

it('等待在忙碌期间到点不抢占，原轮结束后和到期的任务一起投递', async () => {
  await completeFirstTurn();
  const suspended = waitForEvent(t.app.events, ServerEventType.AssistantTranscript, (e) =>
    e.entries.some((v) => v.kind === TranscriptEntryKind.System && v.data.event === TranscriptSystemEvent.Retrying),
  );
  t.fake.enqueue(script().retry('still active').text('first reply'));
  await send('继续');
  await suspended;
  await waitTool(Tool.SessionWait, watch);
  await callInActiveTurn(Tool.SessionScheduleCreate, { ...schedule, kind: 'once', spec: String(clock.now() + 6000) });
  await tick(5000);
  await tick(1000);
  expect(t.fake.prompts).toHaveLength(2);
  expect(t.app.services.assistant.get(id).busy).toBe(true);
  t.fake.recoverModel();
  await t.fake.settled();
  expect(t.fake.prompts).toHaveLength(3);
  expect(t.fake.prompts.at(-1)?.text).toMatch(/Wait elapsed.*check build.*Scheduled task: watch tests.*check CI/s);
  expect((await list()).schedules).toMatchObject([{ status: 'completed', runCount: 1, nextRunAt: null }]);
});

it('忙碌时到期的等待和一次性计划在运行时崩溃重连后只投递一次', async () => {
  await completeFirstTurn();
  t.fake.enqueue(script().retry('still active'));
  await send('继续');
  await waitTool(Tool.SessionWait, watch);
  await callInActiveTurn(Tool.SessionScheduleCreate, { ...schedule, kind: 'once', spec: String(clock.now() + 5000) });
  await tick(5000);
  expect(await list(id)).toMatchObject({ waits: [], schedules: [{ status: 'completed', runCount: 1 }] });
  expect(t.app.services.assistant.get(id).busy).toBe(true);
  expect(t.fake.prompts).toHaveLength(2);
  t.fake.crash();
  t.fake.recoverModel();
  await t.fake.settled();
  t.fake.reconnect();
  const ready = {
    status: RuntimeStatus.Ready,
    path: 'opencode',
    version: '1.19.0',
    url: 'http://localhost',
    startedAt: clock.now(),
    offline: false,
  } as const;
  t.app.events.publish({ type: ServerEventType.RuntimeUpdated, data: ready });
  await t.fake.settled();
  expect(t.fake.prompts).toHaveLength(3);
  expect(t.fake.prompts.at(-1)?.text).toMatch(/Wait elapsed.*check build.*Scheduled task: watch tests.*check CI/s);
  t.app.events.publish({ type: ServerEventType.RuntimeUpdated, data: ready });
  await t.fake.settled();
  expect(t.fake.prompts).toHaveLength(3);
});

it('用户发言取消等待并显示系统说明，使用工具或 REST 取消后不再唤醒', async () => {
  await completeFirstTurn();
  await waitTool(Tool.SessionWait, watch);
  await send('我来接手');
  await t.fake.settled();
  const history = t.app.services.assistant.transcript(id, 0);
  expect(
    history.entries.some(
      (e) => e.kind === TranscriptEntryKind.System && e.data.event === TranscriptSystemEvent.SessionWaitCancelled,
    ),
  ).toBe(true);
  expect((await list()).waits).toEqual([]);
  await waitTool(Tool.SessionWait, watch);
  expect((await waitTool(Tool.SessionWaitCancel, {})).body).toEqual({ cancelled: true });
  const wait = await waitTool(Tool.SessionWait, watch);
  expect((await t.call(cancelSessionWaitOp, { waitId: String(wait.body.waitId) })).status).toBe(204);
  await wake(minute);
  expect(t.fake.prompts).toHaveLength(2);
});

it('多张确认卡分别回执，等待到期只在最后一张解决后合并唤醒', async () => {
  await holdFirstTurn();
  const { project } = await addProject(t);
  const card = await callInActiveTurn('projects_update', { id: project.id, name: 'changed' });
  expect(card.body.status).toBe('needs_confirmation');
  const other = await callInActiveTurn('projects_update', { id: project.id, name: 'another' });
  expect(other.body.status).toBe('needs_confirmation');
  await releaseTurn();
  await waitTool(Tool.SessionWait, watch);
  await wake(5000);
  expect(t.fake.prompts).toHaveLength(1);
  await t.call(cancelAssistantCallOp, { id: String(card.body.confirmation_id) });
  await t.fake.settled();
  expect(t.fake.prompts).toHaveLength(2);
  expect(t.fake.prompts.at(-1)?.text).toContain('projects_update');
  expect(t.fake.prompts.at(-1)?.text).not.toContain('Wait elapsed');
  await t.call(cancelAssistantCallOp, { id: String(other.body.confirmation_id) });
  await t.fake.settled();
  expect(t.fake.prompts).toHaveLength(3);
  expect(t.fake.prompts.at(-1)?.text).toMatch(/Wait elapsed.*projects_update/s);
});

it('会话自行创建、列表、暂停、修改、恢复、完成与删除计划，无确认卡片', async () => {
  await holdFirstTurn();
  const created = await callInActiveTurn(Tool.SessionScheduleCreate, schedule);
  expect(created.isError).toBe(false);
  const item = sessionScheduleSchema.parse(created.body);
  expect(item.nextRunAt).toBe(clock.now() + minute);
  const manage = (action: string, updates = {}) =>
    callInActiveTurn(Tool.SessionScheduleManage, { action, scheduleId: item.id, ...updates });
  expect((await callInActiveTurn(Tool.SessionScheduleManage, { action: 'list' })).body).toEqual({ items: [item] });
  expect((await manage('pause')).body).toMatchObject({ status: 'paused', nextRunAt: null });
  await tick(2 * minute);
  expect((await list(id)).schedules).toMatchObject([{ status: 'paused', runCount: 0, nextRunAt: null }]);
  await manage('update', { title: 'updated', spec: '2', prompt: 'verify' });
  expect((await manage('resume')).body).toMatchObject({ status: 'active', nextRunAt: clock.now() + 2 * minute });
  await releaseTurn();
  expect(t.fake.prompts).toHaveLength(1);
  t.fake.enqueue(script().callDeferredTool(Tool.SessionScheduleManage, { action: 'complete', scheduleId: item.id }));
  await wake(2 * minute);
  expect(t.fake.prompts.at(-1)?.text).toContain(
    `[Scheduled task: updated (id=${item.id})]\nverify\n(If the goal is achieved, use app_call for session_schedule_manage with action="complete" to end this schedule.)`,
  );
  expect((await list(id)).schedules).toMatchObject([
    { status: 'completed', lastRunAt: clock.now(), runCount: 1, nextRunAt: null },
  ]);
  await wake(5 * minute);
  expect(t.fake.prompts).toHaveLength(2);
  expect(
    (await runDeferredTool(t, id, Tool.SessionScheduleManage, { action: 'delete', scheduleId: item.id })).body,
  ).toEqual({ deleted: true });
  expect((await list()).schedules).toEqual([]);
  expect((await t.call(listConfirmationsOp, { id })).body.items).toEqual([]);
});

it('停机错过的多个周期只补一次，等待与计划合并，达到上限停止', async () => {
  await runDeferredTool(t, id, Tool.SessionScheduleCreate, { ...schedule, maxRuns: 2 }, { text: '开始' });
  await waitTool(Tool.SessionWait, watch);
  await restart(20 * minute + 1000);
  await wake(0);
  expect(t.fake.prompts).toHaveLength(2);
  expect(t.fake.prompts.at(-1)?.text).toMatch(/Wait elapsed.*Scheduled task/s);
  expect((await list()).schedules).toMatchObject([{ runCount: 1, nextRunAt: clock.now() + 59000 }]);
  await wake(59000);
  expect((await list()).schedules).toMatchObject([{ runCount: 2, status: 'completed', nextRunAt: null }]);
  await wake(minute);
  expect(t.fake.prompts).toHaveLength(3);
});

it('运行时离线期间到期的消息已持久化，服务重启仅投递一次', async () => {
  await completeFirstTurn();
  await waitTool(Tool.SessionWait, watch);
  t.fake.crash();
  await tick(5000);
  expect((await list()).waits).toEqual([]);
  expect(t.fake.prompts).toHaveLength(1);
  await restart();
  await t.fake.settled();
  expect(t.fake.prompts.at(-1)?.text).toContain('check build');
  await restart();
  await t.fake.settled();
  expect(t.fake.prompts).toHaveLength(2);
});

it('会话之间隔离，归档取消等待及暂停计划，恢复后手动重启，删除级联', async () => {
  const other = (await t.call(createConversationOp, {})).body.id;
  const row = sessionScheduleSchema.parse(
    (await runDeferredTool(t, id, Tool.SessionScheduleCreate, schedule, { text: '开始' })).body,
  );
  const wait = await waitTool(Tool.SessionWait, watch);
  const foreign = await runDeferredTool(
    t,
    other,
    Tool.SessionScheduleManage,
    { action: 'delete', scheduleId: row.id },
    { text: 'second' },
  );
  expect(foreign.body).toMatchObject({ code: ErrorCode.NotFound });
  expect((await waitTool(Tool.SessionWaitCancel, { waitId: wait.body.waitId }, other)).body).toEqual({
    cancelled: false,
  });
  expect(await list(other)).toEqual({ waits: [], schedules: [] });
  await t.call(updateConversationOp, { id, archived: true });
  expect(await list()).toMatchObject({ waits: [], schedules: [{ status: 'paused', nextRunAt: null }] });
  await wake(minute);
  expect(t.fake.prompts).toHaveLength(2);
  await t.call(updateConversationOp, { id, archived: false });
  const updated = await t.call(updateSessionScheduleOp, {
    scheduleId: row.id,
    kind: 'cron',
    spec: '*/5 * * * *',
    status: 'active',
  });
  expect(updated.body.nextRunAt).toBeGreaterThan(clock.now());
  expect((await t.call(deleteSessionScheduleOp, { scheduleId: row.id })).status).toBe(204);
  await runDeferredTool(t, id, Tool.SessionScheduleCreate, schedule);
  await waitTool(Tool.SessionWait, watch);
  expect(await list(id)).toMatchObject({ waits: [{ reason: watch.reason }], schedules: [{ status: 'active' }] });
  expect((await t.call(deleteConversationOp, { id })).status).toBe(204);
  expect(await list()).toEqual({ waits: [], schedules: [] });
});
