import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AssistantPage,
  delegateConversationOp,
  deleteConversationOp,
  ErrorCode,
  getConversationOp,
  DevelopmentWorkspaceKind as Kind,
  listConversationsOp,
  listDelegationsOp,
  openDevelopmentConversationOp,
  PermissionMode,
  DevelopmentRole as Role,
  readWorkspaceFileOp,
  ServerEventType,
  AssistantTurnStatus as Status,
  saveDevelopmentAgentOp,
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
import { addProject } from '../../../test/helpers/tasks.ts';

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
  for (const marker of [a.body.childId, b.body.childId, '证据 A', '证据 B'])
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
it('只读无法提权，写入必须独立且显式授权，子任务不能越过父范围', async () => {
  const mutation = { ...input('编辑'), agentId: Role.Build };
  expect((await app.call(delegateConversationOp, { ...mutation, isolated: true })).status).toBe(403);
  expect((await app.call(delegateConversationOp, { ...mutation, allowWrite: true })).status).toBe(403);
  const a = (await app.call(delegateConversationOp, input('检查'))).body;
  await wait(a.childId);
  expect((await app.call(updateConversationOp, { id: a.childId, agentId: Role.Build })).status).toBe(403);
  expect(
    (await app.call(setConversationPermissionModeOp, { id: a.childId, permissionMode: PermissionMode.Full })).status,
  ).toBe(403);
  const b = await app.call(delegateConversationOp, { ...mutation, allowWrite: true, isolated: true });
  expect(b.status).toBe(201);
  await wait(b.body.childId);
  expect(b.body.directory).not.toBe(a.directory);
  expect(
    (
      await app.call(delegateConversationOp, {
        ...mutation,
        requestId: randomUUID(),
        id: a.childId,
        allowWrite: true,
        isolated: true,
      })
    ).status,
  ).toBe(403);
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
