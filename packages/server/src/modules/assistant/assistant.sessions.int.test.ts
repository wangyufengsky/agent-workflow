import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AssistantPage,
  AutomationAction,
  cancelAssistantCallOp,
  changeAssistantAutomationOp,
  changeSessionRequestOp,
  confirmAssistantCallOp,
  contactSessionOp,
  createConversationOp,
  DevelopmentRole,
  DevelopmentWorkspaceKind,
  deleteConversationOp,
  deleteProjectOp,
  grantSessionAccessOp,
  listConfirmationsOp,
  listConversationsOp,
  OPENCODE_SESSION_AGENT,
  openDevelopmentConversationOp,
  PermissionMode,
  readSessionSourceOp,
  revokeSessionAccessOp,
  SESSION_MAX_AUTOMATIC_TURNS,
  ServerEventType,
  sendAssistantMessageOp,
  sessionRequestOp,
  setConversationPermissionModeOp,
  updateSettingsOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

let t: TestApp;
let a: string;
beforeEach(async () => {
  t = await createTestApp();
  await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1 });
  const { project } = await addProject(t);
  a = (await t.call(createConversationOp, { title: '订单核查', projectId: project.id })).body.id;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await t.close();
});
async function idle(id: string) {
  if (t.app.services.assistant.get(id).busy)
    await waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
}
async function say(id: string, text: string) {
  expect(
    (await t.call(sendAssistantMessageOp, { id, text, context: { page: AssistantPage.Home, params: {} } })).status,
  ).toBe(200);
  await idle(id);
}
function respond(text: string) {
  const prompt = t.fake.promptAssistant.bind(t.fake);
  vi.spyOn(t.fake, 'promptAssistant').mockImplementationOnce((input) => {
    const { replyTo } = JSON.parse(input.text);
    t.fake.enqueue(
      script().callAppTool('reply_session', { replyTo, kind: 'answer', text }).text('不应跨会话转发的尾句'),
    );
    return prompt(input);
  });
}
it('单槽新建只读调查只提供授权提交文件，重复调用只创建一个目标，未提交改动和相邻目录不传递', async () => {
  const marker = randomUUID();
  const { repo, project } = await addProject(t, {
    files: { 'rules/amount.txt': marker, 'unshared/note.txt': 'PRIVATE-CONTROL' },
  });
  const sha = (await repo.git('rev-parse', 'HEAD')).trim();
  await writeFile(join(repo.path, 'rules/amount.txt'), 'LOCAL-ONLY');
  const grant = await t.call(grantSessionAccessOp, {
    id: a,
    projectId: project.id,
    paths: ['rules/amount.txt'],
    returnPaths: ['rules/amount.txt'],
  });
  expect(grant.status).toBe(201);
  const spec = {
    id: a,
    clientKey: randomUUID(),
    grantId: grant.body.id,
    goal: '核对上限',
    expected: '原值',
    title: '老项目调查',
  };
  respond(marker);
  const jobs = await Promise.all([t.call(contactSessionOp, spec), t.call(contactSessionOp, spec)]);
  const first = jobs[0]?.body;
  if (!first) throw new Error('Missing request');
  expect(jobs[0]?.status).toBe(201);
  expect(jobs[1]?.body.targetId).toBe(first.targetId);
  await idle(first.targetId);
  await idle(a);
  const { body } = await t.call(sessionRequestOp, { id: a, requestId: first.id });
  expect(body).toMatchObject({ projectId: project.id, status: 'answered', commit: sha, dirty: true, autoTurns: 2 });
  expect(body.messages.map((m) => m.text)).toEqual(['核对上限', marker]);
  expect((await t.call(contactSessionOp, { ...spec, goal: '改写文件' })).status).toBe(409);
  const chats = (await t.call(listConversationsOp, {})).body.items;
  expect(chats.filter((c) => c.projectId === project.id)).toMatchObject([{ id: first.targetId, title: spec.title }]);
  const turns = t.fake.prompts;
  expect(turns).toHaveLength(2);
  expect(turns[0]?.text).toContain(marker);
  expect(turns[1]?.text).toContain(sha);
  expect(turns[1]?.text).not.toContain('不应跨会话转发的尾句');
  expect(JSON.stringify(turns)).not.toMatch(/PRIVATE-CONTROL|LOCAL-ONLY/);
  expect(await readFile(join(repo.path, 'rules/amount.txt'), 'utf8')).toBe('LOCAL-ONLY');
  expect((await repo.git('status', '--porcelain')).trim()).toBe('M rules/amount.txt');
});
it('已有完全访问会话的获准可见消息按原序号回查，拒绝未授权访问和撤销后的旧链接', async () => {
  const { project, repo } = await addProject(t);
  const c = (
    await t.call(openDevelopmentConversationOp, {
      projectId: project.id,
      kind: DevelopmentWorkspaceKind.Direct,
      agentId: DevelopmentRole.Build,
    })
  ).body.id;
  await t.call(setConversationPermissionModeOp, { id: c, permissionMode: PermissionMode.Full });
  t.fake.enqueue(script().text('保密旁注'));
  await say(c, 'PRIVATE-CONTROL');
  await say(c, '同意按 requestNo 去重');
  const original = t.fake.prompts.at(-1);
  const seq = t.app.services.assistant
    .transcript(c, 0)
    .entries.find((e) => JSON.stringify(e).includes('同意按 requestNo 去重'))?.seq;
  if (!seq) throw new Error('Missing visible message');
  const grant = await t.call(grantSessionAccessOp, {
    id: a,
    targetId: c,
    projectId: project.id,
    history: [seq],
    returnHistory: [seq],
  });
  expect(grant.status).toBe(201);
  respond('使用 requestNo');
  const result = await t.call(contactSessionOp, {
    id: a,
    clientKey: randomUUID(),
    grantId: grant.body.id,
    goal: '核对去重',
    expected: '字段',
  });
  await idle(c);
  await idle(a);
  const call = t.fake.prompts.find((p) => p.agent === OPENCODE_SESSION_AGENT);
  expect(call?.sessionId).not.toBe(original?.sessionId);
  expect(call?.directory).not.toBe(repo.path);
  expect(call?.text).toContain('同意按 requestNo 去重');
  expect(JSON.stringify(call)).not.toMatch(/PRIVATE-CONTROL|保密旁注/);
  const link = { id: a, requestId: result.body.id, seq };
  expect((await t.call(readSessionSourceOp, link)).body.text).toBe('同意按 requestNo 去重');
  expect((await t.call(readSessionSourceOp, { ...link, seq: 1 })).status).toBe(403);
  await t.call(revokeSessionAccessOp, { id: a, grantId: grant.body.id });
  expect((await t.call(readSessionSourceOp, link)).status).toBe(403);
  await say(c, '手工会话仍在');
  expect(t.fake.prompts.at(-1)?.sessionId).toBe(original?.sessionId);
  await t.call(deleteConversationOp, { id: a });
  expect(t.app.services.assistant.get(c).permissionMode).toBe(PermissionMode.Full);
});
it('仅通知不调模型，暂停期间的请求在恢复后处理，漏报不会当作最终答复', async () => {
  const { project } = await addProject(t);
  const targetId = (await t.call(createConversationOp, { projectId: project.id, title: '同名' })).body.id;
  const grant = await t.call(grantSessionAccessOp, { id: a, projectId: project.id, targetId });
  const spec = { id: a, grantId: grant.body.id, goal: '请核实', expected: '清单' };
  await t.call(contactSessionOp, { ...spec, clientKey: randomUUID(), notice: true });
  expect(t.fake.prompts).toHaveLength(0);
  await t.call(changeAssistantAutomationOp, { id: targetId, generation: 0, action: AutomationAction.Pause });
  const job = await t.call(contactSessionOp, { ...spec, clientKey: randomUUID() });
  expect(t.fake.prompts).toHaveLength(0);
  t.fake.enqueue(script().text('没有显式答复'));
  await t.call(changeAssistantAutomationOp, { id: targetId, generation: 0, action: AutomationAction.Resume });
  await idle(targetId);
  await idle(a);
  const detail = (await t.call(sessionRequestOp, { id: a, requestId: job.body.id })).body;
  expect(detail).toMatchObject({ status: 'failed', problem: 'missing_reply' });
  expect(detail.messages).toHaveLength(1);
  expect(t.fake.prompts.length).toBe(2);
});

it('反问换消息 ID 仍累计根预算，暂停后人工只加一次额度，消费可核对', async () => {
  const { project } = await addProject(t);
  const targetId = (await t.call(createConversationOp, { projectId: project.id, title: '预算' })).body.id;
  const grant = await t.call(grantSessionAccessOp, { id: a, projectId: project.id, targetId });
  const prompt = t.fake.promptAssistant.bind(t.fake);
  let count = 0;
  vi.spyOn(t.fake, 'promptAssistant').mockImplementation((input) => {
    const { replyTo, question } = JSON.parse(input.text);
    count++;
    const kind = question ? 'supplement' : count > SESSION_MAX_AUTOMATIC_TURNS ? 'answer' : 'clarify';
    t.fake.enqueue(
      script()
        .callAppTool('reply_session', { replyTo, kind, text: '第' + count + '条' })
        .usage(20, 5),
    );
    return prompt(input);
  });
  const block = waitForEvent(
    t.app.events,
    ServerEventType.AssistantUpdated,
    (c) => c.id === a && !c.busy && count === SESSION_MAX_AUTOMATIC_TURNS,
  );
  const job = await t.call(contactSessionOp, {
    id: a,
    grantId: grant.body.id,
    clientKey: randomUUID(),
    goal: '多轮',
    expected: '明确结果',
  });
  await block;
  const requestId = job.body.id;
  const detail = async () => (await t.call(sessionRequestOp, { id: a, requestId })).body;
  expect(await detail()).toMatchObject({
    budgetHeld: true,
    autoTurns: 12,
    turnLimit: 12,
    tokensInput: 240,
    tokensOutput: 60,
    unknownTurns: 0,
  });
  const extend = { id: a, requestId, action: 'extend', clientKey: randomUUID() } as const;
  expect((await t.call(changeSessionRequestOp, extend)).status).toBe(200);
  await idle(targetId);
  await t.call(changeSessionRequestOp, extend);
  expect(await detail()).toMatchObject({ budgetHeld: true, status: 'answered', autoTurns: 13, turnLimit: 13 });
  expect(count).toBe(13);
});
it('未授权材料不能增加带回范围，项目内重名也不可混发，准备失败不留空对话', async () => {
  const { project } = await addProject(t, { files: { 'ok.txt': 'ok', 'other.txt': 'private' } });
  const request = { id: a, projectId: project.id };
  for (const scope of [
    { paths: ['ok.txt'], returnPaths: ['other.txt'] },
    { paths: ['../other.txt'] },
    { paths: ['missing.txt'] },
    { paths: ['.env'] },
    { history: [1] },
  ])
    expect((await t.call(grantSessionAccessOp, { ...request, ...scope })).status).toBe(403);
  const { body } = await t.call(listConversationsOp, {});
  expect(body.items.filter((c) => c.projectId === project.id)).toEqual([]);
});

it('完全访问也不能替用户同意新目的地。拒绝不留空对话，明确批准后才按旧项目建立调查', async () => {
  const { project } = await addProject(t);
  await t.call(setConversationPermissionModeOp, { id: a, permissionMode: PermissionMode.Full });
  const ask = async () => {
    t.fake.enqueue(
      script()
        .callAppTool('contact_session', {
          project: project.name,
          goal: '核对接口',
          expected: '字段',
          material: '同意发出的摘要',
        })
        .text('等待用户审核'),
    );
    await say(a, '向目标项目发起请求');
    const rows = (await t.call(listConfirmationsOp, { id: a })).body.items.filter((c) => c.status === 'pending');
    expect(rows).toHaveLength(1);
    const [row] = rows;
    if (!row) throw new Error('Missing approval');
    expect(row.input).toMatchObject({ project: project.name, material: '同意发出的摘要' });
    return row.id;
  };
  const chats = async () =>
    (await t.call(listConversationsOp, {})).body.items.filter((c) => c.projectId === project.id);
  const id = await ask();
  expect(await chats()).toHaveLength(0);
  await t.call(cancelAssistantCallOp, { id });
  await idle(a);
  expect(await chats()).toHaveLength(0);
  const next = await ask();
  expect((await t.call(confirmAssistantCallOp, { id: next })).status).toBe(200);
  expect((await t.call(confirmAssistantCallOp, { id: next })).status).toBe(409);
  expect(await chats()).toHaveLength(1);
});
it('目标项目移除立即终止排队的收件。来源对话和另一个独立会话仍在', async () => {
  const { project } = await addProject(t);
  const targetId = (await t.call(createConversationOp, { projectId: project.id, title: '独立会话' })).body.id;
  await t.call(changeAssistantAutomationOp, { id: targetId, action: AutomationAction.Pause, generation: 0 });
  const grant = await t.call(grantSessionAccessOp, { id: a, projectId: project.id, targetId });
  const job = await t.call(contactSessionOp, {
    id: a,
    grantId: grant.body.id,
    clientKey: randomUUID(),
    goal: '未发',
    expected: '回执',
  });
  expect((await t.call(deleteProjectOp, { id: project.id })).status).toBe(204);
  expect((await t.call(sessionRequestOp, { id: a, requestId: job.body.id })).body).toMatchObject({
    status: 'invalid',
    problem: 'project_removed',
  });
  expect(t.app.services.assistant.get(a).busy).toBe(false);
  expect(t.app.services.assistant.get(targetId).busy).toBe(false);
  expect(t.fake.prompts).toHaveLength(0);
});
