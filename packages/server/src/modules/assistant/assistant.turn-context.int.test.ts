import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SkillName } from '@aw/builtin';
import {
  AssistantPage,
  AssistantTurnStatus,
  abortAssistantOp,
  builtinSkillId,
  confirmAssistantCallOp,
  createConversationOp,
  createSkillOp,
  DevelopmentRole,
  DevelopmentWorkspaceKind,
  ErrorCode,
  GitReviewTarget,
  getModelSlotsOp,
  listConfirmationsOp,
  McpToolName,
  openDevelopmentConversationOp,
  PermissionMode,
  ServerEventType,
  sendAssistantMessageOp,
  setSkillScopeOp,
  updateConversationOp,
  updateSettingsOp,
  updateSkillOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

let t: TestApp;
beforeEach(async () => {
  t = await createTestApp();
});
afterEach(() => t.close());
const message = (id: string) => ({ id, text: '继续核对', context: { page: AssistantPage.Home, params: {} } });
const idle = (id: string) =>
  waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);

it('用户、应用回传与定时唤醒共用同一工作区，只有用户轮带本次交付决定', async () => {
  const { project, repo } = await addProject(t);
  const {
    body: { id, workspace },
  } = await t.call(openDevelopmentConversationOp, {
    projectId: project.id,
    agentId: DevelopmentRole.Build,
    kind: DevelopmentWorkspaceKind.Isolated,
  });
  if (!workspace) throw new Error('Missing workspace');
  const done = idle(id);
  expect((await t.call(sendAssistantMessageOp, { ...message(id), delivery: { mode: 'commit' } })).status).toBe(200);
  await done;
  const notified = idle(id);
  await t.app.services.assistant.deliver(id, '项目回执');
  await notified;
  const woken = idle(id);
  t.app.services.assistant.deliverInternalMessage(id, '定时任务', { kind: 'schedule', sourceId: 'timer' });
  await woken;
  expect(t.fake.prompts).toHaveLength(3);
  expect(new Set(t.fake.prompts.map((prompt) => prompt.sessionId)).size).toBe(1);
  const head = await repo.git('-C', workspace.directory, 'rev-parse', 'HEAD');
  for (const [i, prompt] of t.fake.prompts.entries()) {
    expect(prompt.directory).toBe(workspace.directory);
    expect(prompt.system).toContain(workspace.id);
    expect(prompt.system).toContain(head);
    expect(prompt.system).toContain('session_spawn');
    expect(prompt.system).not.toContain('delegate_work');
    expect(prompt.system).toBe(t.fake.prompts[0]?.system);
    expect(prompt.system).not.toMatch(/Source:|Commit only/);
    expect(prompt.text).toContain(i === 0 ? 'Source: user' : 'Source: app');
    expect(prompt.text.includes('Commit only')).toBe(i === 0);
  }
  expect(t.fake.prompts.at(-1)?.text).toContain('schedule');
});

it('隔离会话完全授权时读写当前树，不能通过猜测旧直连名绕过按需审查', async () => {
  const { project, repo } = await addProject(t);
  const {
    body: { id, workspace },
  } = await t.call(openDevelopmentConversationOp, {
    projectId: project.id,
    kind: DevelopmentWorkspaceKind.Isolated,
    agentId: DevelopmentRole.Build,
    permissionMode: PermissionMode.Full,
  });
  if (!workspace) throw new Error('Missing workspace');
  await writeFile(join(repo.path, 'README.md'), 'main');
  await writeFile(join(workspace.directory, 'README.md'), 'isolated');
  t.fake.enqueue(
    script()
      .callDeferredTool('git_status', { id: project.id })
      .callAppTool('gitReviews_start', { id: project.id, target: { kind: GitReviewTarget.Worktree } })
      .callDeferredTool('git_stage', { id: project.id, paths: ['README.md'] })
      .text('已核验'),
  );
  const done = idle(id);
  expect((await t.call(sendAssistantMessageOp, message(id))).status).toBe(200);
  await done;
  expect(t.fake.toolCalls).toHaveLength(3);
  expect(t.fake.toolCalls[0]?.result).toMatchObject({ branch: workspace.branch });
  expect(t.fake.toolCalls[1]?.result).toMatchObject({ code: ErrorCode.McpToolNotAllowed });
  expect(t.fake.toolCalls[2]?.result).toMatchObject({ done: true });
  expect(await repo.git('diff', '--cached')).toBe('');
  expect(await repo.git('-C', workspace.directory, 'show', ':README.md')).toBe('isolated');
  expect((await t.call(listConfirmationsOp, { id })).body.items).toEqual([]);
});

it.each([true, false])(
  '单张成功确认按原消息版本接续，复核选择资格 enabled=%s，其他应用消息不能借用',
  async (enabled) => {
    const name = 'receipt-check';
    const source = `---\nname: ${name}\ndescription: Check receipts\n---\nORIGINAL`;
    const { body: skill } = await t.call(createSkillOp, { source });
    const {
      body: { id },
    } = await t.call(createConversationOp, { permissionMode: PermissionMode.Ask });
    t.fake.enqueue(script().callDeferredTool('settings_update', { 'ui.theme': 'codex' }).text('请确认'));
    const done = idle(id);
    expect((await t.call(sendAssistantMessageOp, { ...message(id), skillIds: [skill.id] })).status).toBe(200);
    await done;
    const [card] = (await t.call(listConfirmationsOp, { id })).body.items;
    if (!card) throw new Error('Missing confirmation');
    expect(
      (await t.call(updateSkillOp, { id: skill.id, source: source.replace('ORIGINAL', 'REVISED') })).body.version,
    ).toBe(2);
    expect((await t.call(setSkillScopeOp, { id: skill.id, assistantEnabled: enabled, bindings: [] })).status).toBe(200);
    const readSkill = () => script().callAppTool(McpToolName.UserSkill, { action: 'load', name }).text('结束');
    t.fake.enqueue(readSkill());
    const continued = idle(id);
    expect((await t.call(confirmAssistantCallOp, { id: card.id })).body.result?.ok).toBe(true);
    await continued;
    const denied = { code: ErrorCode.McpToolNotAllowed };
    expect(t.fake.toolCalls.at(-1)?.result).toMatchObject(enabled ? { content: 'ORIGINAL' } : denied);
    t.fake.enqueue(readSkill());
    const notified = idle(id);
    await t.app.services.assistant.deliver(id, `Use ${name} to check receipts`);
    await notified;
    expect(t.fake.toolCalls.at(-1)?.result).toMatchObject(denied);
  },
);

it('用户 Skill 在单槽队列等待期间被撤权时，出队后不发给模型', async () => {
  await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1 });
  const { body: first } = await t.call(createConversationOp, {});
  const { body: second } = await t.call(createConversationOp, {});
  t.fake.enqueue(script().hang());
  await t.call(sendAssistantMessageOp, message(first.id));
  const { body: skill } = await t.call(createSkillOp, {
    source: '---\nname: queue-scope\ndescription: Check payment\n---\nDo not disclose',
  });
  expect((await t.call(sendAssistantMessageOp, { ...message(second.id), skillIds: [skill.id] })).status).toBe(200);
  expect((await t.call(getModelSlotsOp, {})).body).toMatchObject({ inUse: 1, queued: 1 });
  expect((await t.call(setSkillScopeOp, { id: skill.id, assistantEnabled: false, bindings: [] })).status).toBe(200);
  const stopped = idle(second.id);
  await t.call(abortAssistantOp, { id: first.id });
  expect((await stopped).usage.latest?.status).toBe(AssistantTurnStatus.Failed);
  expect(t.fake.prompts).toHaveLength(1);
  expect((await t.call(getModelSlotsOp, {})).body).toMatchObject({ inUse: 0, queued: 0 });
});

it.each([DevelopmentRole.Plan, DevelopmentRole.Readonly])(
  '%s 不可用的内置方法在记录消息前给出明确错误，切换到 Build 可与用户包一起使用',
  async (role) => {
    const { project } = await addProject(t);
    const { body: chat } = await t.call(openDevelopmentConversationOp, {
      projectId: project.id,
      kind: DevelopmentWorkspaceKind.Isolated,
      agentId: role,
    });
    const { id } = chat;
    const source = '---\nname: user-chart-notes\ndescription: overview\n---\nCHART-PACKAGE';
    const { body: note } = await t.call(createSkillOp, { source });
    const skillIds = [note.id, builtinSkillId(SkillName.AssistantCharts)];
    const send = () => t.call(sendAssistantMessageOp, { ...message(id), skillIds });
    expect((await send()).body).toMatchObject({ error: { code: ErrorCode.SkillAssistantDisabled } });
    expect(t.fake.prompts).toHaveLength(0);
    expect(t.fake.sessions).toHaveLength(0);
    expect(chat.agent?.builtinSkillNames).not.toContain(SkillName.AssistantCharts);
    const changed = await t.call(updateConversationOp, { id, agentId: DevelopmentRole.Build });
    expect(changed.body.agent?.builtinSkillNames).toContain(SkillName.AssistantCharts);
    const done = idle(id);
    expect((await send()).status).toBe(200);
    await done;
    expect(t.fake.prompts.at(-1)?.system).toContain('CHART-PACKAGE');
    expect(t.fake.prompts.at(-1)?.system).toContain('show_chart');
  },
);
