import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  AssistantPage,
  AutomationAction,
  beginSessionContactOp,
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
  replySessionOp,
  revokeSessionAccessOp,
  SESSION_MAX_AUTOMATIC_TURNS,
  ServerEventType,
  sendAssistantMessageOp,
  sessionAccessOp,
  sessionRequestOp,
  sessionRequestsOp,
  setConversationPermissionModeOp,
  updateConversationOp,
  updateSettingsOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';
import { recordWindow } from '../../../test/helpers/window.ts';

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
  const attention = () => t.app.services.assistant.get(a).activity?.requests ?? [];
  expect(attention()).toEqual([{ requestId, budgetHeld: true }]);
  const extend = { id: a, requestId, action: 'extend', clientKey: randomUUID() } as const;
  expect((await t.call(changeSessionRequestOp, extend)).status).toBe(200);
  await idle(targetId);
  await t.call(changeSessionRequestOp, extend);
  expect(await detail()).toMatchObject({ budgetHeld: true, status: 'answered', autoTurns: 13, turnLimit: 13 });
  expect(count).toBe(13);
  expect(attention()).toEqual([{ requestId, budgetHeld: true }]);
  await t.call(changeSessionRequestOp, { id: a, requestId, clientKey: randomUUID(), action: 'cancel' });
  expect(await detail()).toMatchObject({ queued: false, budgetHeld: false, status: 'answered', autoTurns: 13 });
  expect(attention()).toEqual([]);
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

it('已有授权只覆盖指定来源，附加材料仍须确认，取消后不会发送或创建调查', async () => {
  const { project } = await addProject(t, { files: { 'rules.txt': 'approved' } });
  const grant = await t.call(grantSessionAccessOp, {
    id: a,
    projectId: project.id,
    paths: ['rules.txt'],
    returnPaths: ['rules.txt'],
  });
  expect(grant.status).toBe(201);
  const grantId = grant.body.id;
  const material = '额外的未批准说明';
  t.fake.enqueue(
    script().callAppTool('contact_session', { grantId, goal: '核对依据', expected: '结论', material }).text('待确认'),
  );
  await say(a, '额外提供一份说明');
  const cards = (await t.call(listConfirmationsOp, { id: a })).body.items;
  expect(cards).toHaveLength(1);
  const [card] = cards;
  if (!card) throw new Error('Missing confirmation');
  expect(card).toMatchObject({ status: 'pending', input: { grantId, material } });
  expect((await t.call(sessionRequestsOp, { id: a })).body.total).toBe(0);
  expect((await t.call(cancelAssistantCallOp, { id: card.id })).status).toBe(200);
  await idle(a);
  expect((await t.call(sessionRequestsOp, { id: a })).body.total).toBe(0);
  expect((await t.call(listConversationsOp, {})).body.items.some((c) => c.projectId === project.id)).toBe(false);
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

it('直接联系与批准范围同事务。失败不留授权，重放不新增，目标暂停时允许追加说明', async () => {
  const { project } = await addProject(t);
  const base = { id: a, projectId: project.id, goal: '核对行为', expected: '给出结论', clientKey: randomUUID() };
  expect((await t.call(beginSessionContactOp, { ...base, notice: true })).status).toBe(403);
  expect((await t.call(sessionAccessOp, { id: a })).body.items).toHaveLength(0);
  const b = (await t.call(createConversationOp, { projectId: project.id, title: '旧讨论' })).body.id;
  await t.call(changeAssistantAutomationOp, { id: b, action: AutomationAction.Pause, generation: 0 });
  const input = { ...base, targetId: b };
  const result = await t.call(beginSessionContactOp, input);
  expect(result.status).toBe(201);
  expect((await t.call(beginSessionContactOp, input)).body.id).toBe(result.body.id);
  expect((await t.call(beginSessionContactOp, { ...input, goal: '其他' })).status).toBe(409);
  expect((await t.call(sessionAccessOp, { id: a })).body.items).toHaveLength(1);
  const list = async () => (await t.call(sessionRequestOp, { id: a, requestId: result.body.id })).body.messages;
  const first = (await list())[0];
  if (!first) throw new Error('Missing message');
  const supplement = {
    id: a,
    clientKey: randomUUID(),
    replyTo: first.id,
    kind: 'supplement' as const,
    text: '兼容旧版',
  };
  expect((await t.call(replySessionOp, supplement)).status).toBe(201);
  expect(await list()).toMatchObject([{ kind: 'question' }, { kind: 'supplement' }]);
  respond('可兼容');
  await t.call(changeAssistantAutomationOp, { id: b, action: AutomationAction.Resume, generation: 0 });
  await idle(b);
  await idle(a);
  expect(t.fake.prompts[0]?.text).toContain('兼容旧版');
  expect((await list()).at(-1)?.text).toBe('可兼容');
});

it('提议时绑定具体对象。改名后审批不得转投同名对象，重名时只能显式选定', async () => {
  const { project } = await addProject(t);
  const add = async () => (await t.call(createConversationOp, { projectId: project.id, title: '核对' })).body.id;
  const first = await add();
  const propose = async () => {
    t.fake.enqueue(
      script()
        .callAppTool('contact_session', {
          project: project.name,
          target: '核对',
          goal: '提醒核对',
          notice: true,
          expected: '记录',
        })
        .text('请确认'),
    );
    await say(a, '通知核对');
    const item = (await t.call(listConfirmationsOp, { id: a })).body.items.find((c) => c.status === 'pending');
    if (!item) throw new Error('Missing confirmation');
    return item;
  };
  const original = await propose();
  await t.call(updateConversationOp, { id: first, title: '新的标题' });
  const second = await add();
  const approved = await t.call(confirmAssistantCallOp, { id: original.id });
  expect(approved.body.result).toMatchObject({ ok: true, output: { targetId: first } });
  await idle(a);
  await add();
  const ambiguous = await propose();
  expect((await t.call(confirmAssistantCallOp, { id: ambiguous.id })).status).toBe(400);
  const chosen = await t.call(confirmAssistantCallOp, {
    id: ambiguous.id,
    contact: { projectId: project.id, targetId: second, goal: '改成新的要求', notice: true, expected: '记录' },
  });
  expect(chosen.body.result).toMatchObject({ ok: true, output: { targetId: second, goal: '改成新的要求' } });
});
it('目标已人工反问时撤回待发原问题，补充后恰有一个新任务', async () => {
  const { project } = await addProject(t);
  const b = (await t.call(createConversationOp, { projectId: project.id })).body.id;
  for (const id of [a, b])
    await t.call(changeAssistantAutomationOp, { id, action: AutomationAction.Pause, generation: 0 });
  const job = (
    await t.call(beginSessionContactOp, {
      id: a,
      targetId: b,
      projectId: project.id,
      goal: '核对',
      expected: '版本',
      clientKey: randomUUID(),
    })
  ).body;
  const original = (await t.call(sessionRequestOp, { id: b, requestId: job.id })).body.messages[0];
  if (!original) throw new Error('Missing message');
  const reply = await t.call(replySessionOp, {
    id: b,
    replyTo: original.id,
    kind: 'clarify',
    text: '哪个版本',
    clientKey: randomUUID(),
  });
  expect(t.app.services.assistant.get(b).activity?.queued).not.toBe(true);
  await t.call(replySessionOp, {
    id: a,
    replyTo: reply.body.id,
    kind: 'supplement',
    text: '最新版本',
    clientKey: randomUUID(),
  });
  respond('2.0');
  await t.call(changeAssistantAutomationOp, { id: b, action: AutomationAction.Resume, generation: 0 });
  await idle(b);
  expect(t.fake.prompts).toHaveLength(1);
  expect(t.fake.prompts[0]?.text).toContain('最新版本');
});

it('发起联系审批后真实超窗恢复，重试换调用号也不能再次提议，未确认不建目标', async () => {
  const { project } = await addProject(t);
  const ask = { project: project.name, goal: '核实退单', expected: '数值' };
  const prompt = t.fake.promptAssistant.bind(t.fake);
  const prompts = vi.spyOn(t.fake, 'promptAssistant').mockImplementationOnce((input) => {
    const proof = recordWindow(t, input);
    const original = prompt(input);
    return {
      ...original,
      completed: original.completed.then(async (result) => {
        await proof;
        return result;
      }),
    };
  });
  t.fake.enqueue(script().callAppTool('contact_session', ask).error('ContextOverflowError', 'too long'));
  t.fake.enqueue(script().callAppTool('contact_session', ask).text('申请待用户确认'));
  await say(a, '请核实，不要重复');
  expect(prompts).toHaveBeenCalledTimes(2);
  expect(prompts.mock.calls.at(-1)?.[0].system).toContain('"pendingCount":1');
  expect(t.fake.toolCalls.filter((r) => r.name === 'contact_session').map((r) => r.isError)).toEqual([false, true]);
  expect((await t.call(listConfirmationsOp, { id: a })).body.items).toHaveLength(1);
  expect((await t.call(listConversationsOp, {})).body.items.filter((r) => r.projectId === project.id)).toHaveLength(0);
});

it('停在领取后、发送前，恢复两次都不占用根请求的自动额度', async () => {
  const { project } = await addProject(t);
  const targetId = (await t.call(createConversationOp, { projectId: project.id, title: '等待领取' })).body.id;
  await t.call(changeAssistantAutomationOp, { id: targetId, action: AutomationAction.Pause, generation: 0 });
  const grant = (await t.call(grantSessionAccessOp, { id: a, projectId: project.id, targetId })).body;
  const { id: requestId, rootId } = (
    await t.call(contactSessionOp, {
      id: a,
      grantId: grant.id,
      clientKey: randomUUID(),
      goal: '核实旧版',
      expected: '版本',
    })
  ).body;
  const { dataDir } = t;
  await t.close();
  const raw = new DatabaseSync(join(dataDir, 'app.db'));
  try {
    raw
      .prepare('UPDATE assistant_dispatches SET status=?,turn_id=?,message_id=? WHERE subject_id=?')
      .run('claimed', 4100, 'msg_unsubmitted', requestId);
    raw
      .prepare('INSERT INTO assistant_session_root_turns(root_id,turn_id,owner_id) VALUES(?,?,?)')
      .run(rootId, 4100, targetId);
  } finally {
    raw.close();
  }
  for (let i = 0; i < 2; i++) {
    if (i) await t.close();
    t = await createTestApp({ dataDir });
    const detail = (await t.call(sessionRequestOp, { id: a, requestId })).body;
    expect(detail).toMatchObject({ autoTurns: 0, unknownTurns: 0, queued: true });
    expect(t.fake.prompts).toHaveLength(0);
  }
});

it.each([true, false])(
  'R-G 停止和恢复自动工作后，通知可按列表指引读取，撤权立即失效（附材料 %s）',
  async (attached) => {
    const { project } = await addProject(t);
    const b = (await t.call(createConversationOp, { title: '接收方', projectId: project.id })).body.id;
    const grantId = (await t.call(grantSessionAccessOp, { id: a, targetId: b, projectId: project.id })).body.id;
    const marker = randomUUID();
    const receipt = await t.call(contactSessionOp, {
      id: a,
      grantId,
      clientKey: randomUUID(),
      notice: true,
      expected: '知悉',
      goal: attached ? '看共享材料' : '项目说明'.repeat(76) + marker,
      ...(attached && { material: '附带材料' + marker }),
    });
    expect(receipt.status).toBe(201);
    const requestId = receipt.body.id;
    for (const [generation, action] of [AutomationAction.Stop, AutomationAction.Resume].entries())
      expect((await t.call(changeAssistantAutomationOp, { id: b, generation, action })).status).toBe(200);
    await t.fake.settled();
    expect(t.fake.prompts).toHaveLength(0);
    const inspect = 'inspect_session_request';
    const action = attached ? 'material' : 'detail';
    t.fake.enqueue(
      script()
        .callAppTool(inspect, { action: 'list' })
        .callAppTool(inspect, { requestId, action })
        .callAppTool(inspect, { requestId, action: 'material' })
        .text('收到'),
    );
    await say(b, '检查刚送来的通知');
    const [list, read, compat] = t.fake.toolCalls;
    expect.soft(JSON.stringify(list?.result)).toContain('"action":"' + action + '"');
    expect.soft(JSON.stringify(read?.result)).toContain(marker);
    expect.soft(JSON.stringify(compat?.result)).toContain(marker);
    expect((await t.call(sessionRequestOp, { id: b, requestId })).body.retrievedAt).not.toBeNull();
    expect((await t.call(revokeSessionAccessOp, { id: a, grantId })).status).toBe(204);
    t.fake.enqueue(
      script().callAppTool(inspect, { action: 'list' }).callAppTool(inspect, { action, requestId }).text('已撤权'),
    );
    await say(b, '按原来编号再核对');
    const second = t.fake.toolCalls.slice(3);
    expect(JSON.stringify(second[0]?.result)).toContain('"available":false');
    expect(second[1]?.isError).toBe(true);
    expect(JSON.stringify(second)).not.toContain(marker);
    expect(t.fake.prompts.at(-1)?.system).not.toContain(marker);
  },
);
