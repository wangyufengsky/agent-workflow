import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import {
  AssistantPage,
  AssistantToolName,
  abortAssistantOp,
  applyDelegationOp,
  cancelAssistantCallOp,
  confirmAssistantCallOp,
  createConversationOp,
  delegateConversationOp,
  deleteConversationOp,
  discardDelegationWorktreeOp,
  ErrorCode,
  forkAssistantMessageOp,
  getConversationOp,
  getDelegationChangesOp,
  DevelopmentWorkspaceKind as Kind,
  listCollaborationsOp,
  listConfirmationsOp,
  listConversationsOp,
  listDelegationsOp,
  MCP_CALL_ARG,
  MCP_SESSION_ARG,
  openDevelopmentConversationOp,
  PermissionMode,
  DevelopmentRole as Role,
  readWorkspaceFileOp,
  ServerEventType,
  AssistantTurnStatus as Status,
  saveDevelopmentAgentOp,
  searchConversationsOp,
  sendAssistantMessageOp,
  setConversationPermissionModeOp,
  stopDelegationOp,
  updateConversationOp,
  updateSettingsOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { callTool, connectMcp } from '../../../test/helpers/mcp.ts';
import { addProject } from '../../../test/helpers/tasks.ts';
import { backendCommitter, listWorktrees, runGit } from '../git/index.ts';
import { OpencodeEventType as E } from '../opencode/index.ts';

let app: TestApp;
let id: string;
beforeEach(async () => {
  app = await createTestApp();
  const { project } = await addProject(app);
  id = (
    await app.call(openDevelopmentConversationOp, { projectId: project.id, kind: Kind.Direct, agentId: Role.Build })
  ).body.id;
  await app.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1 });
});
afterEach(async () => app.close());
const input = (goal: string) => ({
  id,
  requestId: randomUUID(),
  goal,
  expected: '文件和行号',
  agentId: Role.Readonly,
  allowWrite: false,
  isolated: false,
});
const list = async () => (await app.call(listDelegationsOp, { id })).body.items;
async function wait(childId: string) {
  const current = app.app.services.assistant.get(childId);
  if (current.busy)
    await waitForEvent(app.app.events, ServerEventType.AssistantUpdated, (c) => c.id === childId && !c.busy);
}
async function ask() {
  const sent = await app.call(sendAssistantMessageOp, {
    id,
    text: '汇总',
    context: { page: AssistantPage.Home, params: {} },
  });
  expect(sent.status).toBe(200);
  await wait(id);
  return app.fake.prompts.at(-1)?.text;
}

it('额度为一时复用开发会话槽位，两个来源的结果各回传一次，重试请求不重复派发', async () => {
  app.fake.enqueue(script().tool('read', { filePath: 'a.ts' }).text('证据 A：a.ts(3)'));
  app.fake.enqueue(script().text('证据 B：b.ts(7)'));
  const first = input('阅读 a');
  const a = await app.call(delegateConversationOp, first);
  expect(a.status).toBe(201);
  const b = await app.call(delegateConversationOp, { ...input('阅读 b'), material: '仅给乙的资料' });
  expect(b.status).toBe(201);
  await Promise.all([wait(a.body.childId), wait(b.body.childId)]);
  expect((await app.call(delegateConversationOp, first)).body.childId).toBe(a.body.childId);
  expect(await list()).toMatchObject([
    { outcome: Status.Completed, result: '证据 A：a.ts(3)' },
    { outcome: Status.Completed, result: '证据 B：b.ts(7)' },
  ]);
  expect(app.fake.prompts[0]?.text).not.toContain('仅给乙');
  expect(app.fake.prompts[1]?.text).toContain('仅给乙');
  expect((await app.call(listDelegationsOp, { id: b.body.childId })).body.parentId).toBe(id);
  const chats = (await app.call(listConversationsOp, {})).body.items;
  expect(chats.find((c) => c.id === id)?.delegationParentId).toBeUndefined();
  expect(
    chats
      .filter((c) => c.delegationParentId === id)
      .map((c) => c.id)
      .sort(),
  ).toEqual([a.body.childId, b.body.childId].sort());
  expect((await app.call(getConversationOp, { id: b.body.childId })).body.delegationParentId).toBe(id);
  await app.call(deleteConversationOp, { id: a.body.childId });
  expect((await list())[0]).toMatchObject({ removed: true, result: '证据 A：a.ts(3)' });
  app.fake.enqueue(script().text('汇总完成'));
  const text = await ask();
  for (const marker of [
    `[原会话](/?conversation=${a.body.childId}&original=true)`,
    `[原会话](/?conversation=${b.body.childId}&original=true)`,
    '证据 A',
    '证据 B',
  ])
    expect(text?.split(marker)).toHaveLength(2);
  app.fake.enqueue(script().text('继续'));
  expect(await ask()).not.toContain('Delegation result');
});
it('中止排队不占名额，失败不撤销其他子任务，停止整组保留已结束证据', async () => {
  app.fake.enqueue(script().hang());
  const a = await app.call(delegateConversationOp, input('继续运行'));
  const b = await app.call(delegateConversationOp, input('等名额'));
  expect((await app.call(getConversationOp, { id: b.body.childId })).body.queuePosition).toBe(1);
  await app.call(stopDelegationOp, { id, delegationId: b.body.id });
  expect((await list())[1]?.outcome).toBe(Status.Aborted);
  expect(app.app.services.assistant.get(a.body.childId).busy).toBe(true);
  app.fake.enqueue(script().error('APIError', 'fixture unavailable'));
  const c = await app.call(delegateConversationOp, input('等待后失败'));
  await app.call(stopDelegationOp, { id, delegationId: a.body.id });
  await wait(c.body.childId);
  expect((await list())[2]).toMatchObject({
    outcome: Status.Failed,
    problem: expect.stringContaining('fixture unavailable'),
  });
  app.fake.enqueue(script().hang());
  await app.call(delegateConversationOp, input('最后一项'));
  await app.call(stopDelegationOp, { id });
  expect((await list()).map((j) => j.outcome)).toEqual([Status.Aborted, Status.Aborted, Status.Failed, Status.Aborted]);
});
it('只读无法提权，写入必须显式授权，支持共享工作区 Build，子任务不能越过父范围', async () => {
  const parentDir = app.app.services.assistant.workspaceOf(id).directory;
  const mutation = { ...input('编辑'), agentId: Role.Build };
  expect((await app.call(delegateConversationOp, { ...mutation, isolated: true })).status).toBe(403);
  const shared = await app.call(delegateConversationOp, { ...mutation, allowWrite: true });
  expect(shared.status).toBe(201);
  expect(shared.body.directory).toBe(parentDir);
  expect(shared.body.isolated).toBe(false);
  expect(shared.body.workspaceReleased).toBe(false);
  await wait(shared.body.childId);
  const a = (await app.call(delegateConversationOp, input('检查'))).body;
  await wait(a.childId);
  expect((await app.call(updateConversationOp, { id: a.childId, agentId: Role.Build })).status).toBe(403);
  expect(
    (await app.call(setConversationPermissionModeOp, { id: a.childId, permissionMode: PermissionMode.Full })).status,
  ).toBe(403);
  const b = await app.call(delegateConversationOp, {
    ...mutation,
    requestId: randomUUID(),
    allowWrite: true,
    isolated: true,
  });
  expect(b.status).toBe(201);
  expect(b.body.isolated).toBe(true);
  await wait(b.body.childId);
  expect(b.body.directory).not.toBe(a.directory);
  for (const isolated of [true, false]) {
    expect(
      (
        await app.call(delegateConversationOp, {
          ...mutation,
          requestId: randomUUID(),
          id: a.childId,
          allowWrite: true,
          isolated,
        })
      ).status,
    ).toBe(403);
  }
});
it('重启后中断未收尾的委派，不自动重跑', async () => {
  app.fake.enqueue(script().hang());
  await app.call(delegateConversationOp, input('未完成'));
  await app.call(delegateConversationOp, input('未开始'));
  const { dataDir } = app;
  await app.close();
  app = await createTestApp({ dataDir });
  expect((await list()).map((job) => job.outcome)).toEqual([Status.Interrupted, Status.Interrupted]);
  expect(app.fake.prompts).toHaveLength(0);
});
it('子会话使用角色或父会话模型，在独立目录只读取父会话明确选中的附件快照', async () => {
  const workspace = app.app.services.assistant.workspaceOf(id);
  const modelPreference = { model: 'opencode/fake-model', variant: 'deep' };
  await app.call(updateConversationOp, { id, modelPreference });
  const path = 'source.ts';
  await writeFile(join(workspace.directory, path), 'line one\nselected line\n');
  const file = (await app.call(readWorkspaceFileOp, { id, workspaceId: workspace.id, path })).body;
  if (file.kind !== 'text') throw new Error('Expected text');
  const message = {
    id,
    text: '所选内容',
    context: { page: AssistantPage.Home, params: {} },
    workspaceFiles: [{ workspaceId: workspace.id, path, version: file.version, lines: { from: 2, to: 2 } }],
  };
  expect((await app.call(sendAssistantMessageOp, message)).status).toBe(200);
  await wait(id);
  const [attachment] = app.app.services.assistant.listAttachments(id);
  if (!attachment) throw new Error('Missing source');
  await writeFile(join(workspace.directory, path), 'new value');
  const a = (
    await app.call(delegateConversationOp, {
      ...input('解释'),
      agentId: Role.Build,
      isolated: true,
      allowWrite: true,
      attachmentIds: [attachment.id],
    })
  ).body;
  await wait(a.childId);
  expect(app.app.services.assistant.listAttachments(a.childId)).toEqual([attachment]);
  expect(app.app.services.assistant.get(a.childId).modelPreference).toEqual(modelPreference);
  const agent = (
    await app.call(saveDevelopmentAgentOp, {
      projectId: workspace.projectId,
      role: Role.Readonly,
      name: '审查',
      description: '检查代码',
      prompt: '检查样式',
      modelPreference: { ...modelPreference, variant: null },
    })
  ).body;
  const b = (await app.call(delegateConversationOp, { ...input('审查'), agentId: agent.id })).body;
  await wait(b.childId);
  expect(app.app.services.assistant.get(b.childId).usage.latest?.variant).toBeNull();
  expect(app.app.services.assistant.listAttachments(b.childId)).toEqual([]);
  expect(
    (await app.call(delegateConversationOp, { ...input('越界'), id: b.childId, attachmentIds: [attachment.id] }))
      .status,
  ).toBe(403);
});

it('从自定义角色编辑器也无法给只读子对话切换到 Build', async () => {
  const workspace = app.app.services.assistant.workspaceOf(id);
  const definition = {
    name: '独立分析',
    description: '检查代码',
    prompt: '检查函数',
    role: Role.Readonly,
    projectId: workspace.projectId,
    modelPreference: null,
  };
  const agent = (await app.call(saveDevelopmentAgentOp, definition)).body;
  const child = (await app.call(delegateConversationOp, { ...input('请审查'), agentId: agent.id })).body;
  await wait(child.childId);
  const proposed = await app.call(saveDevelopmentAgentOp, { ...definition, id: agent.id, role: Role.Build });
  expect(proposed.status).toBe(403);
  expect(app.app.services.assistant.get(child.childId).agent?.role).toBe(Role.Readonly);
});

it('同一角色的多个会话中有写入委派未结束时保留父角色，停止后可改为只读', async () => {
  const workspace = app.app.services.assistant.workspaceOf(id);
  const definition = {
    name: '协同开发',
    description: '检查和修改代码',
    prompt: '核对项目约定',
    role: Role.Build,
    projectId: workspace.projectId,
    modelPreference: null,
  };
  const agent = (await app.call(saveDevelopmentAgentOp, definition)).body;
  await app.call(updateConversationOp, { id, agentId: agent.id });
  const other = (
    await app.call(openDevelopmentConversationOp, {
      projectId: workspace.projectId,
      kind: Kind.Direct,
      workspaceId: workspace.id,
      agentId: agent.id,
    })
  ).body;
  app.fake.enqueue(script().hang());
  const child = await app.call(delegateConversationOp, {
    ...input('修正问题'),
    agentId: Role.Build,
    allowWrite: true,
    isolated: true,
  });
  expect(child.status).toBe(201);
  const change = () => app.call(saveDevelopmentAgentOp, { ...definition, id: agent.id, role: Role.Readonly });
  expect((await change()).body).toMatchObject({ error: { code: ErrorCode.AssistantDelegationScope } });
  expect(app.app.services.assistant.get(other.id).agent?.role).toBe(Role.Build);
  await app.call(stopDelegationOp, { id, delegationId: child.body.id });
  expect((await change()).status).toBe(200);
  expect(app.app.services.assistant.get(id).agent?.role).toBe(Role.Readonly);
  expect(app.app.services.assistant.get(other.id).agent?.role).toBe(Role.Readonly);
});

it('模型由真实会话上下文发起两项只读委派，无须手填父会话和权限', async () => {
  app.fake.enqueue(
    script()
      .callAppTool('delegate_work', { goal: '读入口', expected: '模块入口' })
      .callAppTool('delegate_work', { goal: '读测试', expected: '缺失用例' })
      .text('已交给两位同事'),
  );
  app.fake.enqueue(script().text('入口是 index.ts'));
  app.fake.enqueue(script().text('缺少异常路径'));
  await ask();
  await app.fake.settled();
  expect(app.fake.toolCalls).toMatchObject([{ isError: false }, { isError: false }]);
  const children = await list();
  expect(children).toHaveLength(2);
  await Promise.all(children.map((c) => wait(c.childId)));
  expect((await list()).map((job) => job.outcome)).toEqual([Status.Completed, Status.Completed]);
});

async function startParent() {
  app.fake.enqueue(script().hang());
  expect(
    (
      await app.call(sendAssistantMessageOp, {
        id,
        text: '分别核对并提交结论',
        context: { page: AssistantPage.Home, params: {} },
      })
    ).status,
  ).toBe(200);
  const sessionId = app.fake.prompts.at(-1)?.sessionId;
  if (!sessionId) throw new Error('No active session');
  return sessionId;
}
it('模型不得伪造父 ID/授权，只有开发会话和可信调用 ID 可委派，重放复用排队及完成的委派', async () => {
  const mcp = await connectMcp(app.assistantMcpUrl, app.app.assistantMcpToken);
  try {
    const { tools } = await mcp.listTools();
    expect(tools.some((t) => t.name === AssistantToolName.DelegateWork)).toBe(false);
    expect(tools.some((t) => t.name === AssistantToolName.SessionSpawn)).toBe(true);
    const exposed = app.app.assistantTools().find((t) => t.name === AssistantToolName.DelegateWork);
    if (!exposed) throw new Error('Missing delegation tool');
    expect(Object.keys(exposed.inputSchema.properties ?? {}).sort()).toEqual([
      'attachmentIds',
      'expected',
      'goal',
      'isolated',
      'material',
      'role',
    ]);
    expect(tools.some((t) => t.name === 'assistant_delegateConversation')).toBe(false);
    const sessionId = await startParent();
    const args = { goal: '核对入口', expected: '列出入口', [MCP_SESSION_ARG]: sessionId };
    const call = (extra: Record<string, unknown>) =>
      callTool(mcp, AssistantToolName.DelegateWork, { ...args, ...extra });
    const trusted = { [MCP_CALL_ARG]: 'read_1' };
    for (const extra of [
      {},
      { ...trusted, id: 'other' },
      { ...trusted, allowWrite: true },
      { ...trusted, parentId: id },
      { ...trusted, sourceSeq: 9 },
      { ...trusted, attachmentIds: ['other'] },
    ]) {
      expect((await call(extra)).isError).toBe(true);
    }
    expect(await list()).toHaveLength(0);
    const result = await call(trusted);
    expect(result.body).toMatchObject({ queuePosition: 1, status: Status.Running });
    expect(await call(trusted)).toEqual(result);
    expect(await list()).toHaveLength(1);
    const items = (await app.call(listCollaborationsOp, { id })).body.items;
    expect(items).toMatchObject([{ kind: 'delegation', id: result.body.id, queuePosition: 1, seq: 1 }]);
    await app.call(abortAssistantOp, { id });
    await wait(String(result.body.childId));
    await startParent();
    expect((await call(trusted)).body).toMatchObject({
      id: result.body.id,
      status: Status.Completed,
      queuePosition: null,
    });
    expect(await list()).toHaveLength(1);
    await app.call(abortAssistantOp, { id });
    id = (await app.call(createConversationOp, {})).body.id;
    expect((await call({ ...trusted, [MCP_SESSION_ARG]: await startParent() })).isError).toBe(true);
    expect(await list()).toHaveLength(0);
  } finally {
    await mcp.close();
  }
});

it('Build 先确认再隔离，已拒绝、待确认或已批准的同一调用不再申请，回执只给真实工具名', async () => {
  const mcp = await connectMcp(app.assistantMcpUrl, app.app.assistantMcpToken);
  try {
    const sessionId = await startParent();
    const call = (key: string) =>
      callTool(mcp, AssistantToolName.DelegateWork, {
        goal: '修改说明',
        expected: '列出改动',
        role: Role.Build,
        isolated: true,
        [MCP_SESSION_ARG]: sessionId,
        [MCP_CALL_ARG]: key,
      });
    const pending = await call('reject');
    expect(pending.body.status).toBe('needs_confirmation');
    expect(await call('reject')).toEqual(pending);
    expect(await list()).toHaveLength(0);
    await app.call(cancelAssistantCallOp, { id: String(pending.body.confirmation_id) });
    expect((await call('reject')).body.status).toBe('cancelled');
    expect(await list()).toHaveLength(0);
    const accepted = await call('accept');
    expect(accepted.body.status).toBe('needs_confirmation');
    expect((await app.call(confirmAssistantCallOp, { id: String(accepted.body.confirmation_id) })).status).toBe(200);
    const [job] = await list();
    if (!job) throw new Error('Missing job');
    expect(job.role).toBe(Role.Build);
    expect(job.isolated).toBe(true);
    expect(job.workspaceId).toBeTruthy();
    expect(job.workspaceReleased).toBe(false);
    expect(job.directory).not.toBe(app.app.services.assistant.workspaceOf(id).directory);
    expect((await call('accept')).body).toMatchObject({ id: job.id, childId: job.childId, queuePosition: 1 });
    expect((await app.call(listConfirmationsOp, { id })).body.items).toHaveLength(2);
    await app.call(abortAssistantOp, { id });
    await wait(job.childId);
    await wait(id);
    const prompt = app.fake.prompts
      .filter((p) => p.sessionId === sessionId)
      .map((p) => p.text)
      .join('\n');
    expect(prompt.split('delegate_work')).toHaveLength(3);
    expect(prompt).not.toContain('assistant_delegateConversation');
    expect(await list()).toHaveLength(1);
  } finally {
    await mcp.close();
  }
});

it('写委派晚于另一轮消息获得批准，回链仍是调用时的消息', async () => {
  app.fake.enqueue(
    script()
      .callAppTool(AssistantToolName.DelegateWork, { goal: '改文件', expected: '给出摘要', role: Role.Build })
      .text('请批准'),
  );
  await ask();
  const [card] = (await app.call(listConfirmationsOp, { id })).body.items;
  if (!card) throw new Error('Missing confirmation');
  const source = app.app.services.assistant.history(id).entries[0];
  await ask();
  expect((await app.call(confirmAssistantCallOp, { id: card.id })).status).toBe(200);
  await app.fake.settled();
  expect((await app.call(listCollaborationsOp, { id })).body.items).toMatchObject([
    { kind: 'delegation', seq: source?.seq },
  ]);
});

it('其他对话的真实附件不进入写委派确认卡，避免在当前对话展示其资料', async () => {
  const workspace = app.app.services.assistant.workspaceOf(id);
  const path = 'private-note.txt';
  await writeFile(join(workspace.directory, path), 'foreign material');
  const file = (await app.call(readWorkspaceFileOp, { id, workspaceId: workspace.id, path })).body;
  if (file.kind !== 'text') throw new Error('Expected text');
  await app.call(sendAssistantMessageOp, {
    id,
    text: '这里的文件只在当前对话',
    context: { page: AssistantPage.Home, params: {} },
    workspaceFiles: [{ workspaceId: workspace.id, path, version: file.version }],
  });
  await wait(id);
  const [fileInOtherChat] = app.app.services.assistant.listAttachments(id);
  if (!fileInOtherChat) throw new Error('Missing attachment');
  id = (
    await app.call(openDevelopmentConversationOp, {
      projectId: workspace.projectId,
      kind: Kind.Direct,
      agentId: Role.Build,
    })
  ).body.id;
  app.fake.enqueue(
    script()
      .callAppTool(AssistantToolName.DelegateWork, {
        goal: '改说明',
        expected: '摘要',
        role: Role.Build,
        attachmentIds: [fileInOtherChat.id],
      })
      .text('完成'),
  );
  await ask();
  expect((await app.call(listConfirmationsOp, { id })).body.items).toHaveLength(0);
  expect(app.fake.toolCalls.at(-1)).toMatchObject({ isError: true, result: { code: ErrorCode.AttachmentNotFound } });
  expect(await list()).toHaveLength(0);
});

it('补充说明仅送给委派所属的主助手，不把内部编号写进用户正文或重跑子工作', async () => {
  const job = (await app.call(delegateConversationOp, input('分析性能'))).body;
  await wait(job.childId);
  const text = '请补充说明采样范围';
  const message = { id, text, delegationId: job.id, context: { page: AssistantPage.Home, params: {} } };
  expect((await app.call(sendAssistantMessageOp, { ...message, id: job.childId })).status).toBe(404);
  expect((await app.call(sendAssistantMessageOp, message)).status).toBe(200);
  await wait(id);
  expect(app.fake.prompts.at(-1)?.text).toContain(job.id);
  const user = app.app.services.assistant.history(id).entries.find((e) => e.kind === 'user_message');
  expect(user).toMatchObject({ data: { text } });
  expect(await list()).toHaveLength(1);
});

it('只读父会话即使完全访问也不能申请 Build 委派，已明确放行的 Build 不重复确认', async () => {
  const { projectId } = app.app.services.assistant.workspaceOf(id);
  for (const role of [Role.Readonly, Role.Plan, Role.Build]) {
    id = (
      await app.call(openDevelopmentConversationOp, {
        projectId,
        kind: Kind.Direct,
        agentId: role,
        permissionMode: PermissionMode.Full,
      })
    ).body.id;
    app.fake.enqueue(
      script()
        .callAppTool(AssistantToolName.DelegateWork, { goal: '改文件', expected: '汇报', role: Role.Build })
        .text('结束'),
    );
    await ask();
    await app.fake.settled();
    expect((await app.call(listConfirmationsOp, { id })).body.items).toEqual([]);
    if (role === Role.Build) {
      await Promise.all((await list()).map((j) => wait(j.childId)));
      expect(await list()).toMatchObject([{ role: Role.Build, outcome: Status.Completed }]);
    } else {
      expect(app.fake.toolCalls.at(-1)).toMatchObject({
        isError: true,
        result: { code: ErrorCode.AssistantDelegationScope },
      });
      expect(await list()).toHaveLength(0);
    }
  }
});

it('删除父对话并重启后，委派可检索但不会成为独立对话，分叉仍独立', async () => {
  app.fake.enqueue(script().text('已核对退款状态'));
  const job = (await app.call(delegateConversationOp, input('核对退款'))).body;
  await wait(job.childId);
  const point = app.app.services.assistant.transcript(job.childId, 0).entries.findLast((e) => e.kind === 'text');
  if (!point) throw new Error('Missing reply');
  const branch = await app.call(forkAssistantMessageOp, { id: job.childId, seq: point.seq });
  expect(branch.status).toBe(201);
  const primary = async () =>
    (await app.call(listConversationsOp, {})).body.items
      .filter((c) => !c.delegationParentId && !c.archived)
      .map((c) => c.id);
  expect(await primary()).not.toContain(job.childId);
  expect((await app.call(deleteConversationOp, { id })).status).toBe(204);
  expect(await primary()).toEqual([branch.body.id]);
  const { dataDir } = app;
  await app.close();
  app = await createTestApp({ dataDir });
  expect(await primary()).toEqual([branch.body.id]);
  expect((await app.call(getConversationOp, { id: job.childId })).body.delegationParentId).toBe(id);
  const hits = await app.call(searchConversationsOp, { q: '已核对退款状态', offset: 0 });
  expect(hits.body.items).toContainEqual(expect.objectContaining({ id: job.childId, seq: point.seq }));
  expect((await app.call(listCollaborationsOp, { query: job.goal })).body.items).toEqual([]);
  expect((await app.call(updateConversationOp, { id: job.childId, agentId: Role.Build })).status).toBe(403);
  expect(
    (await app.call(setConversationPermissionModeOp, { id: job.childId, permissionMode: PermissionMode.Full })).status,
  ).toBe(403);
});

it('清理已收紧授权的父会话不能恢复原委派的写入和完全访问', async () => {
  await app.call(setConversationPermissionModeOp, { id, permissionMode: PermissionMode.Full });
  const child = await app.call(delegateConversationOp, {
    ...input('独立编辑'),
    agentId: Role.Build,
    isolated: true,
    allowWrite: true,
  });
  expect(child.status).toBe(201);
  const childId = child.body.childId;
  await wait(childId);
  for (const conversationId of [childId, id]) {
    expect(
      (await app.call(setConversationPermissionModeOp, { id: conversationId, permissionMode: PermissionMode.Ask }))
        .status,
    ).toBe(200);
    expect((await app.call(updateConversationOp, { id: conversationId, agentId: Role.Readonly })).status).toBe(200);
  }
  expect((await app.call(deleteConversationOp, { id })).status).toBe(204);
  expect((await app.call(updateConversationOp, { id: childId, agentId: Role.Build })).status).toBe(403);
  expect(
    (await app.call(setConversationPermissionModeOp, { id: childId, permissionMode: PermissionMode.Full })).status,
  ).toBe(403);
});

it.each([false, true])('整组停止覆盖正在准备隔离工作区的下级，保留本地改动：%s', async (dirty) => {
  const assistant = app.app.services.assistant;
  const { directory, projectId } = assistant.workspaceOf(id);
  await app.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 2 });
  const other = await app.call(openDevelopmentConversationOp, { projectId, kind: Kind.Direct, agentId: Role.Build });
  app.fake.enqueue(script().hang());
  const outside = await app.call(delegateConversationOp, { ...input('另一会话的工作'), id: other.body.id });
  expect(outside.status).toBe(201);
  app.fake.enqueue(script().hang());
  const parent = await app.call(delegateConversationOp, input('仍在执行'));
  expect(parent.status).toBe(201);
  const parentId = parent.body.childId;
  const request = { ...input('准备中的委派'), id: parentId, isolated: true };
  // 真实 post-checkout 已到达，但 Git 还没返回。等上级停止后再放行，确保两条请求按指定顺序交错。
  const checkout = Promise.withResolvers<ServerResponse>();
  const gate = createServer((_, response) => checkout.resolve(response));
  gate.listen(0, '127.0.0.1');
  try {
    await once(gate, 'listening');
    const address = gate.address();
    if (!address || typeof address === 'string') throw new Error('Missing checkout listener');
    await writeFile(
      join(directory, '.git', 'hooks', 'post-checkout'),
      `#!/usr/bin/env node\nrequire('node:http').get('http://127.0.0.1:${address.port}', response => response.resume());\n`,
      { mode: 0o755 },
    );
    app.fake.enqueue(script().hang());
    const next = app.call(delegateConversationOp, request);
    const hook = await Promise.race([checkout.promise, next]);
    if ('status' in hook) throw new Error(`Checkout ended early: ${hook.status}`);
    const tree = (await listWorktrees(directory)).find((t) => t.path !== directory);
    if (!tree) throw new Error('Missing isolated worktree');
    const file = join(tree.path, 'local-notes.txt');
    if (dirty) await writeFile(file, '用户笔记');
    const stopped = waitForEvent(app.app.events, ServerEventType.AssistantUpdated, (c) => c.id === parentId && !c.busy);
    const stopping = app.call(stopDelegationOp, { id });
    await stopped;
    hook.end();
    const [created, stop] = await Promise.all([next, stopping]);
    const jobs = (await app.call(listDelegationsOp, { id: parentId })).body.items;
    expect(jobs).toMatchObject([{ id: request.requestId, outcome: Status.Aborted, result: null }]);
    const [child] = jobs;
    if (!child) throw new Error('Missing stopped child');
    expect(assistant.get(child.childId)).toMatchObject({ busy: false, queuePosition: null, usage: { latest: null } });
    expect(assistant.get(parentId).busy).toBe(false);
    expect((await app.call(delegateConversationOp, request)).body).toMatchObject({
      childId: child.childId,
      outcome: Status.Aborted,
    });
    expect(assistant.get(outside.body.childId)).toMatchObject({ busy: true, queuePosition: null });
    expect(app.fake.prompts.map((p) => p.text)).toEqual([
      expect.stringContaining('另一会话的工作'),
      expect.stringContaining('仍在执行'),
    ]);
    if (dirty) {
      for (const response of [created, stop]) {
        expect(response.status).toBe(409);
        expect(response.body).toMatchObject({ error: { code: ErrorCode.AssistantWorkspaceBusy } });
      }
      expect(await readFile(file, 'utf8')).toBe('用户笔记');
    } else {
      expect(stop.status).toBe(204);
      expect(created.status).toBe(201);
      expect(created.body).toMatchObject({ childId: child.childId, outcome: Status.Aborted });
      expect(existsSync(tree.path)).toBe(false);
      expect((await listWorktrees(directory)).map((t) => t.path)).toEqual([directory]);
    }
    const fresh = await app.call(delegateConversationOp, { ...input('新的委派'), id: parentId });
    expect(fresh.status).toBe(201);
    expect(assistant.get(fresh.body.childId)).toMatchObject({ busy: true, queuePosition: null });
    expect(app.fake.prompts.at(-1)?.text).toContain('新的委派');
    expect((await app.call(stopDelegationOp, { id })).status).toBe(204);
    await app.call(sendAssistantMessageOp, {
      id: parentId,
      text: '下一轮',
      context: { page: AssistantPage.Home, params: {} },
    });
    await wait(parentId);
    expect(app.fake.prompts.at(-1)?.text).toMatch(/^下一轮\n\n<turn_context>/);
    expect(app.fake.prompts.at(-1)?.text).not.toContain('App updates:');
    expect(assistant.get(outside.body.childId).busy).toBe(true);
    expect((await app.call(stopDelegationOp, { id: other.body.id })).status).toBe(204);
  } finally {
    gate.closeAllConnections();
    gate.close();
  }
});

it('单槽整组停止穿过已完成的中间节点，同时取消排队的直属委派', async () => {
  app.fake.enqueue(script().callAppTool('delegate_work', { goal: '检查下游', expected: '简报' }).text('已派发'));
  app.fake.enqueue(script().callAppTool('delegate_work', { goal: '检查写入', expected: '证据' }).text('已细分'));
  app.fake.enqueue(script().hang());
  await ask();
  await app.fake.settled();
  const [first] = await list();
  if (!first) throw new Error('Missing direct delegation');
  await wait(first.childId);
  const nested = async () => (await app.call(listDelegationsOp, { id: first.childId })).body.items;
  const [second] = await nested();
  if (!second) throw new Error('Missing nested delegation');
  const sibling = await app.call(delegateConversationOp, input('另一个直属委派'));
  expect(sibling.status).toBe(201);
  expect(await list()).toMatchObject([{ outcome: Status.Completed }, { finishedAt: null }]);
  const assistant = app.app.services.assistant;
  expect(assistant.get(sibling.body.childId).queuePosition).toBe(1);
  expect(assistant.get(second.childId)).toMatchObject({ busy: true, delegationActive: true });
  expect((await app.call(stopDelegationOp, { id })).status).toBe(204);
  expect(assistant.get(sibling.body.childId).busy).toBe(false);
  expect(assistant.get(second.childId).busy).toBe(false);
  expect(await list()).toMatchObject([{ outcome: Status.Completed }, { outcome: Status.Aborted }]);
  expect(await nested()).toMatchObject([{ outcome: Status.Aborted }]);
  expect(app.fake.prompts.map((p) => p.text).join('\n')).not.toContain('另一个直属委派');
});

it('仅下级活跃时，单停其他委派不干扰它，整组停止后晚到的空闲事件不重启或回送结果', async () => {
  const first = (await app.call(delegateConversationOp, input('整理资料'))).body;
  await wait(first.childId);
  app.fake.enqueue(script().text('未完成的报告').hang());
  const second = (await app.call(delegateConversationOp, { ...input('核对字段'), id: first.childId })).body;
  const sessionId = app.fake.prompts.at(-1)?.sessionId;
  if (!sessionId) throw new Error('Missing nested session');
  const sibling = (await app.call(delegateConversationOp, input('另一项'))).body;
  expect((await app.call(stopDelegationOp, { id, delegationId: sibling.id })).status).toBe(204);
  expect(app.app.services.assistant.get(second.childId).busy).toBe(true);
  expect((await app.call(stopDelegationOp, { id })).status).toBe(204);
  app.fake.replay([{ type: E.Idle, sessionId }]);
  await app.fake.settled();
  expect(app.fake.aborts).toContain(sessionId);
  expect(app.fake.prompts.filter((p) => p.sessionId === sessionId)).toHaveLength(1);
  expect((await app.call(listDelegationsOp, { id: first.childId })).body.items).toMatchObject([
    { outcome: Status.Aborted },
  ]);
  await app.call(sendAssistantMessageOp, {
    id: first.childId,
    text: '下一轮',
    context: { page: AssistantPage.Home, params: {} },
  });
  await wait(first.childId);
  expect(app.fake.prompts.at(-1)?.text).toMatch(/^下一轮\n\n<turn_context>/);
  expect(app.fake.prompts.at(-1)?.text).not.toContain('App updates:');
});

it('共享工作区 Build 委派默认不建 worktree，继承父权限模式，Full 与 Assisted 自动放行', async () => {
  const { projectId, directory } = app.app.services.assistant.workspaceOf(id);
  for (const mode of [PermissionMode.Full, PermissionMode.Assisted]) {
    const parentId = (
      await app.call(openDevelopmentConversationOp, {
        projectId,
        kind: Kind.Direct,
        agentId: Role.Build,
        permissionMode: mode,
      })
    ).body.id;
    app.fake.enqueue(
      script()
        .callAppTool(AssistantToolName.DelegateWork, { goal: '共享改文件', expected: '汇报', role: Role.Build })
        .text('已派发'),
    );
    app.fake.enqueue(script().text('完成修改'));
    await app.call(sendAssistantMessageOp, {
      id: parentId,
      text: '开始',
      context: { page: AssistantPage.Home, params: {} },
    });
    await wait(parentId);
    await app.fake.settled();
    expect((await app.call(listConfirmationsOp, { id: parentId })).body.items).toEqual([]);
    const [job] = (await app.call(listDelegationsOp, { id: parentId })).body.items;
    if (!job) throw new Error('Missing shared delegation');
    expect(job).toMatchObject({
      role: Role.Build,
      isolated: false,
      workspaceReleased: false,
      directory,
    });
    expect(app.app.services.assistant.get(job.childId).permissionMode).toBe(mode);
    await wait(job.childId);
    app.fake.enqueue(script().text('汇总'));
    await app.call(sendAssistantMessageOp, {
      id: parentId,
      text: '汇总',
      context: { page: AssistantPage.Home, params: {} },
    });
    await wait(parentId);
    expect(app.fake.prompts.at(-1)?.text).toContain('"isolated":false');
  }
  const askParent = (
    await app.call(openDevelopmentConversationOp, {
      projectId,
      kind: Kind.Direct,
      agentId: Role.Build,
      permissionMode: PermissionMode.Ask,
    })
  ).body.id;
  app.fake.enqueue(
    script()
      .callAppTool(AssistantToolName.DelegateWork, { goal: '询问改文件', expected: '汇报', role: Role.Build })
      .text('请确认'),
  );
  await app.call(sendAssistantMessageOp, {
    id: askParent,
    text: '开始',
    context: { page: AssistantPage.Home, params: {} },
  });
  await wait(askParent);
  expect((await app.call(listConfirmationsOp, { id: askParent })).body.items).toHaveLength(1);
  const readonlyParent = (
    await app.call(openDevelopmentConversationOp, {
      projectId,
      kind: Kind.Direct,
      agentId: Role.Readonly,
      permissionMode: PermissionMode.Assisted,
    })
  ).body.id;
  app.fake.enqueue(
    script()
      .callAppTool(AssistantToolName.DelegateWork, { goal: '越权改文件', expected: '汇报', role: Role.Build })
      .text('结束'),
  );
  await app.call(sendAssistantMessageOp, {
    id: readonlyParent,
    text: '开始',
    context: { page: AssistantPage.Home, params: {} },
  });
  await wait(readonlyParent);
  expect(app.fake.toolCalls.at(-1)).toMatchObject({
    isError: true,
    result: { code: ErrorCode.AssistantDelegationScope },
  });
});

it('隔离工作树 applyDelegationOp 应用已提交、未提交与未跟踪改动，冲突不污染目标目录，支持 release 清理', async () => {
  const parentDir = app.app.services.assistant.workspaceOf(id).directory;
  const trackedPath = join(parentDir, 'tracked.txt');
  await writeFile(trackedPath, 'line1\nline2\n');
  await runGit(['add', 'tracked.txt'], { cwd: parentDir });
  await runGit([...backendCommitter(), 'commit', '-m', 'add tracked'], { cwd: parentDir });

  const job = (
    await app.call(delegateConversationOp, {
      ...input('隔离改动'),
      agentId: Role.Build,
      allowWrite: true,
      isolated: true,
    })
  ).body;
  await wait(job.childId);
  expect(job.isolated).toBe(true);
  expect(job.workspaceReleased).toBe(false);

  // 已提交改动 + 未提交编辑 + 未跟踪文件
  await writeFile(join(job.directory, 'committed.txt'), 'from commit\n');
  await runGit(['add', 'committed.txt'], { cwd: job.directory });
  await runGit([...backendCommitter(), 'commit', '-m', 'child commit'], { cwd: job.directory });
  await writeFile(join(job.directory, 'tracked.txt'), 'line1\nchild edit\n');
  await writeFile(join(job.directory, 'untracked.txt'), 'brand new\n');

  // getDelegationChangesOp 与 apply 同口径，同时包含已提交、未提交与未跟踪改动
  const preview = await app.call(getDelegationChangesOp, { id, delegationId: job.id });
  expect(preview.status).toBe(200);
  expect(preview.body.files.map((f) => f.path).sort()).toEqual(['committed.txt', 'tracked.txt', 'untracked.txt']);
  expect(preview.body.files.find((f) => f.path === 'committed.txt')).toMatchObject({
    code: 'A ',
    additions: 1,
    deletions: 0,
  });

  // 制造冲突，验证不会污染目标工作区
  await writeFile(trackedPath, 'line1\nparent conflict\n');
  const conflict = await app.call(applyDelegationOp, { id, delegationId: job.id });
  expect(conflict.status).toBeGreaterThanOrEqual(400);
  expect(conflict.body).toMatchObject({ error: { code: ErrorCode.GitCommandFailed } });
  expect(await readFile(trackedPath, 'utf8')).toBe('line1\nparent conflict\n');
  expect(existsSync(join(parentDir, 'committed.txt'))).toBe(false);
  expect(existsSync(join(parentDir, 'untracked.txt'))).toBe(false);

  // 恢复干净基线后应用成功（暂不释放）
  await writeFile(trackedPath, 'line1\nline2\n');
  const applied = await app.call(applyDelegationOp, { id, delegationId: job.id, release: false });
  expect(applied.status).toBe(200);
  expect(applied.body.empty).toBe(false);
  expect(applied.body.released).toBe(false);
  expect(applied.body.appliedFiles.sort()).toEqual(['committed.txt', 'tracked.txt', 'untracked.txt']);
  expect(await readFile(join(parentDir, 'committed.txt'), 'utf8')).toBe('from commit\n');
  expect(await readFile(trackedPath, 'utf8')).toBe('line1\nchild edit\n');
  expect(await readFile(join(parentDir, 'untracked.txt'), 'utf8')).toBe('brand new\n');
  expect(existsSync(job.directory)).toBe(true);
  expect((await list()).find((j) => j.id === job.id)?.workspaceReleased).toBe(false);

  // 无改动工作树配合 release: true 会清理 worktree 并返回 empty: true
  const emptyJob = (
    await app.call(delegateConversationOp, {
      ...input('无改动'),
      agentId: Role.Build,
      allowWrite: true,
      isolated: true,
    })
  ).body;
  await wait(emptyJob.childId);
  const emptyApplied = await app.call(applyDelegationOp, { id, delegationId: emptyJob.id, release: true });
  expect(emptyApplied.status).toBe(200);
  expect(emptyApplied.body).toEqual({ appliedFiles: [], released: true, empty: true });
  expect(existsSync(emptyJob.directory)).toBe(false);
  expect((await list()).find((j) => j.id === emptyJob.id)?.workspaceReleased).toBe(true);
});

it('discardDelegationWorktreeOp 可丢弃含未提交改动的隔离工作树并标记 workspaceReleased', async () => {
  const job = (
    await app.call(delegateConversationOp, {
      ...input('实验性改动'),
      agentId: Role.Build,
      allowWrite: true,
      isolated: true,
    })
  ).body;
  await wait(job.childId);
  await writeFile(join(job.directory, 'scratch.txt'), 'uncommitted draft\n');
  expect(existsSync(job.directory)).toBe(true);

  const discarded = await app.call(discardDelegationWorktreeOp, { id, delegationId: job.id });
  expect(discarded.status).toBe(204);
  expect(existsSync(job.directory)).toBe(false);
  expect((await list()).find((j) => j.id === job.id)).toMatchObject({
    isolated: true,
    workspaceReleased: true,
  });

  const retryApply = await app.call(applyDelegationOp, { id, delegationId: job.id });
  expect(retryApply.status).toBeGreaterThanOrEqual(400);
  expect(retryApply.body).toMatchObject({ error: { code: ErrorCode.AssistantWorkspaceUnavailable } });
});

it('父会话自身处于隔离工作区时，共享工作区子会话不标记为独立工作树且禁止丢弃或应用', async () => {
  const projectId = app.app.services.assistant.workspaceOf(id).projectId;
  const isoParent = (
    await app.call(openDevelopmentConversationOp, {
      projectId,
      kind: Kind.Isolated,
      agentId: Role.Build,
      permissionMode: PermissionMode.Full,
    })
  ).body;
  const parentDir = app.app.services.assistant.workspaceOf(isoParent.id).directory;
  const parentDraft = join(parentDir, 'parent-wip.txt');
  await writeFile(parentDraft, 'do not delete\n');

  const sharedChild = (
    await app.call(delegateConversationOp, {
      ...input('同隔离工作区协作'),
      id: isoParent.id,
      agentId: Role.Build,
      allowWrite: true,
      isolated: false,
    })
  ).body;
  await wait(sharedChild.childId);
  expect(sharedChild.directory).toBe(parentDir);
  expect(sharedChild.isolated).toBe(false);
  expect(sharedChild.workspaceReleased).toBe(false);
  expect((await app.call(listDelegationsOp, { id: isoParent.id })).body.items[0]).toMatchObject({
    id: sharedChild.id,
    isolated: false,
    workspaceReleased: false,
  });

  for (const call of [
    app.call(getDelegationChangesOp, { id: isoParent.id, delegationId: sharedChild.id }),
    app.call(applyDelegationOp, { id: isoParent.id, delegationId: sharedChild.id, release: true }),
    app.call(discardDelegationWorktreeOp, { id: isoParent.id, delegationId: sharedChild.id }),
  ]) {
    const res = await call;
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.body).toMatchObject({ error: { code: ErrorCode.AssistantWorkspaceUnavailable } });
  }
  expect(existsSync(parentDir)).toBe(true);
  expect(await readFile(parentDraft, 'utf8')).toBe('do not delete\n');
});
