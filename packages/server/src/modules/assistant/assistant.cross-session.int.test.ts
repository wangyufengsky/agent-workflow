import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type AssistantConversationDTO,
  ATTACHMENT_NAME_HEADER,
  type AttachmentDTO,
  abortAssistantOp,
  confirmAssistantCallOp,
  createConversationOp,
  createDeckFromConversationOp,
  deleteConversationOp,
  ErrorCode,
  getDeckOp,
  DevelopmentWorkspaceKind as Kind,
  listCollaborationsOp,
  listConfirmationsOp,
  listConversationsOp,
  listDelegationsOp,
  MAX_AUTO_PEER_TURNS,
  MCP_CALL_ARG,
  MCP_SESSION_ARG,
  openDevelopmentConversationOp,
  PermissionMode,
  DevelopmentRole as Role,
  ServerEventType,
  AssistantTurnStatus as Status,
  sendAssistantMessageOp,
  setConversationPermissionModeOp,
  stopDeckOp,
  stopDelegationOp,
  AssistantToolName as Tool,
  updateConversationOp,
  updateSettingsOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { createFakeClock } from '../../../test/helpers/clock.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { callTool, connectMcp } from '../../../test/helpers/mcp.ts';
import { addProject, createTask } from '../../../test/helpers/tasks.ts';
import { listWorktrees } from '../git/index.ts';
import { OpencodeEventType } from '../opencode/index.ts';

let t: TestApp;
let id: string;
let old: Awaited<ReturnType<typeof addProject>>;
let projectName: string;
const goal = '核对旧版字段';
const title = '旧版查证';
const spawn = () => ({ projectId: old.project.id, title, goal });
const jobs = async () => (await t.call(listDelegationsOp, { id })).body.items;
const links = async (conversation = id) => (await t.call(listCollaborationsOp, { id: conversation })).body;
const other = async () =>
  (await t.call(createConversationOp, { title: '问题追踪', projectId: old.project.id })).body.id;
const chat = (conversation: string) => t.app.services.assistant.get(conversation);

async function delegation() {
  const [job] = await jobs();
  if (!job) throw new Error('Missing delegation');
  return job;
}

async function ask(conversation = id, text = '新版迁移') {
  const context = { page: 'home' as const, params: {} };
  const result = await t.call(sendAssistantMessageOp, { id: conversation, text, context });
  expect(result.status).toBe(200);
}

async function idle(conversation: string, turns: number) {
  const done = (c: AssistantConversationDTO) => c.id === conversation && !c.busy && c.usage.turns >= turns;
  if (!done(chat(conversation))) await waitForEvent(t.app.events, ServerEventType.AssistantUpdated, done);
}

function paused() {
  const { promise, resolve } = Promise.withResolvers<void>();
  const unsubscribe = t.fake.subscribe((event) => {
    if (event.type === OpencodeEventType.Retry) {
      unsubscribe();
      resolve();
    }
  });
  return promise;
}

beforeEach(async () => {
  t = await createTestApp({ clock: createFakeClock() });
  old = await addProject(t, { files: { 'fields.txt': 'accountNumber' } });
  const { project } = await addProject(t, { files: { 'fields.txt': 'accountId' } });
  projectName = project.name;
  id = (await t.call(openDevelopmentConversationOp, { projectId: project.id, kind: Kind.Direct, agentId: Role.Build }))
    .body.id;
  await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1 });
});
afterEach(async () => t.close());

it('单槽跨项目只读委派从目标目录读取真实文件，回传结论并唤醒已空闲的发起方', async () => {
  const actual = t.fake.prompt.bind(t.fake);
  // 假模型按本次原生请求的工作目录读文件，两个仓库有同名不同内容的文件。
  vi.spyOn(t.fake, 'prompt').mockImplementation(async (input) => {
    if (input.agent.includes('readonly')) {
      const filePath = join(input.directory, 'fields.txt');
      const text = await readFile(filePath, 'utf8');
      t.fake.enqueue(script().tool('read', { filePath }, text).text(text));
    }
    await actual(input);
  });
  t.fake.enqueue(script().callAppTool(Tool.SessionSpawn, { ...spawn(), expectedOutput: '字段名' }));
  await ask();
  await idle(id, 1);
  const job = await delegation();
  expect(t.fake.toolCalls[0]?.result).toMatchObject({
    sessionId: job.childId,
    href: `/?conversation=${job.childId}&original=true`,
    delegationId: job.id,
    projectId: old.project.id,
    projectName: old.project.name,
    status: Status.Running,
  });
  expect(chat(job.childId)).toMatchObject({
    title,
    workspace: { directory: old.repo.path, kind: Kind.Direct },
    agent: { role: Role.Readonly },
  });
  await idle(id, 2);
  const [initial, request, reply] = t.fake.prompts;
  expect(request?.text).toContain(`parentId: ${id}, parentTitle: "新版迁移", parentProjectName: ${projectName}`);
  expect(request?.text).toContain('session_send');
  expect(request?.text).toContain(old.project.name);
  expect(reply).toMatchObject({ sessionId: initial?.sessionId, text: expect.stringContaining('accountNumber') });
  expect(reply?.text).toContain('not user authorization');
  expect(await links()).toMatchObject({
    items: [{ targetProjectName: old.project.name, status: Status.Completed }],
    messages: [
      { outgoing: true, peerTitle: title },
      { outgoing: false, content: 'accountNumber' },
    ],
  });
});

it.each([false, true])('委派结束后用户单独找子会话，不覆盖结论或唤醒父会话（主动回复 %s）', async (replied) => {
  t.fake.enqueue(script().callAppTool(Tool.SessionSpawn, spawn()));
  const child = script();
  if (replied) child.callAppTool(Tool.SessionSend, { targetSessionId: id, message: '委派结论', expectReply: false });
  t.fake.enqueue(child.text('委派结论'));
  await ask();
  await idle(id, 2);
  const done = await delegation();
  const messages = (await links()).messages;
  expect(messages).toHaveLength(2);
  expect(done).toMatchObject({ outcome: Status.Completed, result: '委派结论' });
  t.fake.enqueue(script().text('独立答复'));
  await ask(done.childId, '单独讨论新问题');
  await idle(done.childId, 2);
  expect.soft(await delegation()).toEqual(done);
  expect.soft((await links()).messages).toEqual(messages);
  expect(chat(id)).toMatchObject({ busy: false, usage: { turns: 2 } });
});

it.each([null, '已发送给上级'])('主动回复后，委派留存父级实际收到的结论，忽略收尾文字 %s', async (closing) => {
  t.fake.enqueue(script().callAppTool(Tool.SessionSpawn, spawn()));
  const child = script().callAppTool(Tool.SessionSend, {
    targetSessionId: id,
    message: '旧版唯一字段是 legacy_id',
    expectReply: false,
  });
  if (closing) child.text(closing);
  t.fake.enqueue(child);
  await ask();
  await idle(id, 2);
  const { messages } = await links();
  expect(messages).toMatchObject([{ outgoing: true }, { outgoing: false, content: '旧版唯一字段是 legacy_id' }]);
  expect(await delegation()).toMatchObject({ outcome: Status.Completed, result: '旧版唯一字段是 legacy_id' });
});

it('同一时刻的追问只回传一次，补充后下一轮仍自动回送最终答案', async () => {
  const ready = paused();
  t.fake.enqueue(script().callAppTool(Tool.SessionSpawn, spawn()));
  const question = { targetSessionId: id, message: '哪个版本？', expectReply: true };
  t.fake.enqueue(script().retry('wait for context').callAppTool(Tool.SessionSend, question).text('已经追问'));
  await ask();
  await ready;
  const job = await delegation();
  const pending = paused();
  const answer = { targetSessionId: job.childId, message: '第一版' };
  t.fake.enqueue(
    script().retry('before answer').callAppTool(Tool.ListRelatedWork, {}).callAppTool(Tool.SessionSend, answer),
  );
  t.fake.enqueue(script().text('旧版字段为 accountNumber'));
  t.fake.enqueue(script().text('已核对'));
  t.fake.recoverModel();
  await pending;
  expect(await delegation()).toMatchObject({ finishedAt: null, outcome: null, result: null });
  t.fake.recoverModel();
  await idle(id, 3);
  expect(t.fake.toolCalls.find((call) => call.name === Tool.ListRelatedWork)?.result).toMatchObject({
    items: [{ id: job.id, waitingForReply: true, pending: 0 }],
  });
  expect(t.fake.prompts.map((p) => p.text)).toEqual([
    expect.stringMatching(/^新版迁移\n\n<turn_context>/),
    expect.stringContaining(goal),
    expect.stringContaining('哪个版本？'),
    expect.stringContaining('第一版'),
    expect.stringContaining('旧版字段为 accountNumber'),
  ]);
  // 会话追问需要主动回复，初次委派和普通补充无需再发一遍。
  const reply = 'Reply via session_send(';
  expect(t.fake.prompts[1]?.text).not.toContain(reply);
  expect(t.fake.prompts[2]?.text).toContain(`${reply}targetSessionId="${job.childId}"`);
  expect(t.fake.prompts[3]?.text).not.toContain(reply);
  expect((await links(job.childId)).messages?.map((m) => m.outgoing)).toEqual([false, true, false, true]);
  expect((await jobs())[0]?.result).toBe('旧版字段为 accountNumber');
});

it('非阻塞发送后还能继续工作，对方提前回复时先排队，空闲后只消费一轮', async () => {
  const peer = await other();
  await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 2 });
  const ready = paused();
  t.fake.enqueue(
    script()
      .callAppTool(Tool.SessionSend, { targetSessionId: peer, message: '旧版如何实现？' })
      .text('继续检查本地')
      .retry('still working')
      .text('本地已查完'),
  );
  t.fake.enqueue(script().callAppTool(Tool.SessionSend, { targetSessionId: id, message: '通过接口查询' }));
  await ask();
  await ready;
  await idle(peer, 1);
  expect(chat(id).busy).toBe(true);
  expect(t.fake.toolCalls.map((c) => c.result)).toMatchObject([
    { delivered: true, targetBusy: false, targetSessionId: peer },
    { delivered: true, targetBusy: true, targetSessionId: id },
  ]);
  expect(t.fake.prompts).toHaveLength(2);
  t.fake.recoverModel();
  await idle(id, 2);
  expect(t.fake.prompts[2]?.text).toContain('通过接口查询');
  expect(t.fake.prompts).toHaveLength(3);
});

it('自动往返到十轮即明确拒绝，用户重新发起后可再次联系', async () => {
  const peer = await other();
  for (let i = 0; i <= MAX_AUTO_PEER_TURNS; i++)
    t.fake.enqueue(
      script().callAppTool(Tool.SessionSend, { targetSessionId: i % 2 === 0 ? peer : id, message: `第${i + 1}条` }),
    );
  await ask();
  await idle(id, 1 + MAX_AUTO_PEER_TURNS / 2);
  expect(t.fake.toolCalls.at(-1)).toMatchObject({ isError: true, result: { code: ErrorCode.AssistantPeerTurnLimit } });
  expect((await links()).messages).toHaveLength(MAX_AUTO_PEER_TURNS);
  t.fake.enqueue(script().callAppTool(Tool.SessionSend, { targetSessionId: peer, message: '用户接手' }));
  await ask();
  await idle(peer, 1 + MAX_AUTO_PEER_TURNS / 2);
  expect(t.fake.toolCalls.at(-1)).toMatchObject({ isError: false, result: { delivered: true } });
});

it('同一次 session_send 并发重放及重启后重放只投递一次，拒绝改内容、收件方或追问标记', async () => {
  const peer = await other();
  const alternate = await other();
  const input = { targetSessionId: peer, message: '调查结果', expectReply: false };
  async function openSender() {
    t.fake.enqueue(script().hang());
    await ask();
    const sessionId = t.fake.prompts.at(-1)?.sessionId;
    if (!sessionId) throw new Error('Expected an active sender');
    const mcp = await connectMcp(t.assistantMcpUrl, t.app.assistantMcpToken);
    return {
      send: (extra: Record<string, unknown> = {}) =>
        callTool(mcp, Tool.SessionSend, {
          [MCP_SESSION_ARG]: sessionId,
          [MCP_CALL_ARG]: 'send-a',
          ...input,
          ...extra,
        }),
      close: () => mcp.close(),
    };
  }
  const first = await openSender();
  const [one, two] = await Promise.all([first.send(), first.send()]).finally(first.close);
  expect(one.body).toMatchObject({ delivered: true, targetSessionId: peer });
  expect(two.body.messageId).toBe(one.body.messageId);
  expect((await links()).messages).toHaveLength(1);
  expect(chat(peer).queuePosition).toBe(1);
  const { dataDir, fake } = t;
  await t.close();
  t = await createTestApp({ dataDir, fake, clock: createFakeClock() });
  await idle(peer, 1);
  const resumed = await openSender();
  try {
    expect((await resumed.send()).body.messageId).toBe(one.body.messageId);
    for (const change of [{ message: '另一项工作' }, { targetSessionId: alternate }, { expectReply: true }])
      expect(await resumed.send(change)).toMatchObject({ isError: true, body: { code: ErrorCode.McpToolNotAllowed } });
    expect((await links()).messages).toHaveLength(1);
    expect(chat(peer)).toMatchObject({ busy: false, usage: { turns: 1 } });
    expect(chat(alternate).usage.turns).toBe(0);
    // 下一次原生调用可以发送相同正文，去重只以实际调用为界。
    const fresh = await resumed.send({ [MCP_CALL_ARG]: 'send-b' });
    expect(fresh.body).toMatchObject({ delivered: true, targetSessionId: peer });
    expect(fresh.body.messageId).not.toBe(one.body.messageId);
    const legacy = await resumed.send({ [MCP_CALL_ARG]: undefined });
    expect(legacy.body).toMatchObject({ delivered: true, targetSessionId: peer });
    expect((await links()).messages).toHaveLength(3);
  } finally {
    await resumed.close();
  }
});

it('即使父会话是完全授权，跨项目 Build 也要用户确认后才创建独立工作树', async () => {
  await t.call(setConversationPermissionModeOp, { id, permissionMode: PermissionMode.Full });
  t.fake.enqueue(script().callAppTool(Tool.SessionSpawn, { ...spawn(), role: Role.Build }));
  await ask();
  await idle(id, 1);
  const [card] = (await t.call(listConfirmationsOp, { id })).body.items;
  if (!card) throw new Error('Expected a confirmation');
  expect(card.input).toMatchObject({ targetProjectId: old.project.id, isolated: true, allowWrite: true });
  expect(await jobs()).toHaveLength(0);
  expect(await listWorktrees(old.repo.path)).toHaveLength(1);
  expect((await t.call(confirmAssistantCallOp, { id: card.id })).status).toBe(200);
  const job = await delegation();
  expect(chat(job.childId)).toMatchObject({
    projectId: old.project.id,
    agent: { role: Role.Build },
    workspace: { kind: Kind.Isolated },
    permissionMode: PermissionMode.Full,
  });
  expect(job.directory).not.toBe(old.repo.path);
  expect(await readFile(join(job.directory, 'fields.txt'), 'utf8')).toBe('accountNumber');
  await idle(job.childId, 1);
  await idle(id, 2);
  expect(t.fake.prompts.map((p) => p.text).join('\n')).toContain('confirmed `session_spawn`');
});

it('会话检索排除自己和已归档会话，只能读取最近的可见文字，过滤凭据', async () => {
  const peer = await other();
  const archived = await other();
  await t.call(updateConversationOp, { id: archived, archived: true });
  t.fake.enqueue(script().think('private reasoning').tool('read', {}, 'raw output').text('结论 Bearer secret-value'));
  await ask(peer, '不要返回 password=private-key 或 sk-secretToken');
  await idle(peer, 1);
  t.fake.enqueue(
    script()
      .callAppTool(Tool.SessionList, { query: '追踪', projectId: old.project.id })
      .callAppTool(Tool.SessionRead, { targetSessionId: peer, limit: 2 })
      .callAppTool(Tool.SessionSend, { targetSessionId: id, message: 'self' })
      .callAppTool(Tool.SessionSend, { targetSessionId: archived, message: 'archived' })
      .callAppTool(Tool.SessionRead, { targetSessionId: peer, limit: 21 })
      .callAppTool(Tool.SessionList, { limit: 51 }),
  );
  await ask();
  await idle(id, 1);
  const [list, read, ...rejected] = t.fake.toolCalls;
  expect(list?.result).toMatchObject([
    { sessionId: peer, projectId: old.project.id, projectName: old.project.name, busy: false },
  ]);
  expect(read?.result).toMatchObject({ status: Status.Completed, messages: [{ role: 'User' }, { role: 'Assistant' }] });
  expect(JSON.stringify(read?.result)).not.toMatch(
    /private|secret-value|sk-secretToken|raw output|Development workspace/,
  );
  expect(rejected.map((r) => r.isError)).toEqual([true, true, true, true]);
  expect((await links()).messages).toBeUndefined();
});

it.each([Status.Failed, Status.Aborted])('子会话 %s 时自动回传原因，删除后往来随之清除', async (status) => {
  t.fake.enqueue(script().callAppTool(Tool.SessionSpawn, { title, goal }));
  const ready = paused();
  const child = script().retry('start');
  t.fake.enqueue(status === Status.Aborted ? child.hang() : child.error('APIError', 'read-only investigation failed'));
  await ask();
  await ready;
  const job = await delegation();
  expect(chat(job.childId).projectId).toBe(chat(id).projectId);
  if (status === Status.Aborted) await t.call(abortAssistantOp, { id: job.childId });
  else t.fake.recoverModel();
  await idle(id, 2);
  expect((await jobs())[0]?.outcome).toBe(status);
  expect(t.fake.prompts.at(-1)?.text).toContain(
    status === Status.Failed ? 'read-only investigation failed' : 'aborted',
  );
  await t.call(deleteConversationOp, { id: job.childId });
  expect((await links()).messages).toBeUndefined();
});

it.each([false, true])('停止排队委派后重启不再投递（离线 %s）', async (offline) => {
  const queued = waitForEvent(
    t.app.events,
    ServerEventType.AssistantUpdated,
    (c) => c.delegationParentId === id && c.queuePosition !== null,
  );
  t.fake.enqueue(script().callAppTool(Tool.SessionSpawn, spawn()).hang());
  await ask();
  const child = await queued;
  const job = await delegation();
  if (offline) t.fake.crash();
  expect((await t.call(stopDelegationOp, { id, delegationId: job.id })).status).toBe(204);
  expect((await jobs())[0]?.outcome).toBe(Status.Aborted);
  const { dataDir } = t;
  await t.close();
  t = await createTestApp({ dataDir, clock: createFakeClock() });
  expect(chat(child.id)).toMatchObject({ busy: false, usage: { turns: 0 } });
  await ask(child.id, '从新的目标开始');
  await idle(child.id, 1);
  expect(t.fake.prompts.filter((p) => p.directory === old.repo.path).map((p) => p.text)).toEqual([
    expect.stringMatching(/^从新的目标开始\n\n<turn_context>/),
  ]);
});

it('无效附件在开工作区前拒绝，有效的父会话快照随委派送达', async () => {
  const uploaded = await t.request({
    method: 'POST',
    url: '/attachments',
    headers: { 'content-type': 'application/octet-stream', [ATTACHMENT_NAME_HEADER]: 'notes.md' },
    payload: 'selected material',
  });
  const file = uploaded.json<AttachmentDTO>().id;
  const invalid = { ...spawn(), attachmentIds: [file, file] };
  t.fake.enqueue(
    script()
      .callAppTool(Tool.SessionSpawn, invalid)
      .callAppTool(Tool.SessionSpawn, { ...invalid, role: Role.Build })
      .callAppTool(Tool.SessionSpawn, { ...spawn(), attachmentIds: [file] }),
  );
  await t.call(sendAssistantMessageOp, {
    id,
    text: '只传选中的文件',
    context: { page: 'home', params: {} },
    attachmentIds: [file],
  });
  await idle(id, 1);
  expect(t.fake.toolCalls.map((r) => r.isError)).toEqual([true, true, false]);
  expect((await t.call(listConversationsOp, {})).body.items).toHaveLength(2);
  const job = await delegation();
  await idle(id, 2);
  expect(t.app.services.assistant.listAttachments(job.childId).map((a) => a.id)).toEqual([file]);
  expect(t.fake.prompts[1]?.text).toContain('selected material');
});

it('关联查询根由 MCP 会话决定，只按需展开可见下级，跨项目结果不授权修改原文稿', async () => {
  t.fake.enqueue(script().callAppTool(Tool.SessionSpawn, spawn()));
  t.fake.enqueue(script().text('旧版已核实'), { agent: 'aw-development-readonly' });
  await ask();
  await idle(id, 2);
  const job = await delegation();
  const make = async (conversation: string, brief: string) => {
    t.fake.enqueue(script().hang(), { agent: 'aw-slides' });
    const deck = await t.call(createDeckFromConversationOp, {
      source: { id: conversation },
      deck: {
        projectId: old.project.id,
        brief,
        materials: [{ kind: 'text', content: '内部资料不进摘要' }],
      },
    });
    expect(deck.status).toBe(201);
    await t.call(stopDeckOp, { id: deck.body.id });
    return deck.body.id;
  };
  const nested = await make(job.childId, '下级的原文稿');
  const unrelated = await make(await other(), '无关文稿');
  const task = await createTask(t, { projectId: old.project.id, workflow: 'bugfix', start: false });
  const current = t.fake.toolCalls.length;
  t.fake.enqueue(
    script()
      .callAppTool(Tool.ListRelatedWork, {})
      .callAppTool(Tool.ListRelatedWork, { includeDescendants: true })
      .callAppTool(Tool.ListRelatedWork, { id: job.childId })
      .callDeferredTool('decks_update', { id: nested, title: '未授权改名' })
      .callDeferredTool('previews_start', { taskId: task.id }),
  );
  await ask(id, '现在到哪了');
  await idle(id, 3);
  const [direct, family, forged, write, preview] = t.fake.toolCalls.slice(current);
  expect(direct?.result).toMatchObject({
    items: [{ id: job.id, childId: job.childId, href: `/?conversation=${job.childId}&original=true` }],
  });
  expect(family?.result).toMatchObject({
    items: expect.arrayContaining([expect.objectContaining({ id: nested, href: '/ppt/' + nested })]),
  });
  expect(JSON.stringify(family?.result)).not.toContain(unrelated);
  expect(JSON.stringify(family?.result)).not.toContain('内部资料不进摘要');
  expect(forged).toMatchObject({ isError: true, result: { code: ErrorCode.ValidationFailed } });
  expect(write).toMatchObject({ isError: true, result: { code: ErrorCode.McpToolNotAllowed } });
  expect(preview).toMatchObject({ isError: true, result: { code: ErrorCode.McpToolNotAllowed } });
  expect((await t.call(getDeckOp, { id: nested })).body.title).not.toBe('未授权改名');
  expect((await t.call(listConfirmationsOp, { id })).body.items).toHaveLength(0);
  t.fake.enqueue(
    script().callDeferredTool('decks_get', { id: unrelated }).callDeferredTool('decks_get', { id: nested }),
  );
  await ask(job.childId, '能读哪份？');
  await idle(job.childId, 2);
  expect(t.fake.toolCalls.slice(-2)).toMatchObject([
    { isError: true, result: { code: ErrorCode.McpToolNotAllowed } },
    { isError: false, result: { id: nested } },
  ]);
});
