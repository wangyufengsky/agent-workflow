import { SkillName } from '@aw/builtin';
import {
  AssistantPage,
  AssistantTurnStatus,
  abortAssistantOp,
  builtinSkillId,
  confirmAssistantCallOp,
  createSkillOp,
  ErrorCode,
  DevelopmentWorkspaceKind as Kind,
  listConfirmationsOp,
  listDelegationsOp,
  McpToolName,
  openDevelopmentConversationOp,
  PermissionDecision,
  PermissionMode,
  DevelopmentRole as Role,
  replyAssistantPermissionOp,
  ServerEventType,
  sendAssistantMessageOp,
  setConversationPermissionModeOp,
  setSkillScopeOp,
  AssistantToolName as Tool,
  TranscriptEntryKind,
  updateSettingsOp,
  updateSkillOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

let t: TestApp;
let id: string;
let projectId: string;
const skill = McpToolName.UserSkill;
const path = 'scripts/report.cjs';
const run = (name: string) => ({ action: 'run', name, path, interpreter: 'node' });
const load = (name: string) => ({ action: 'load', name });
const denied = { isError: true, result: { code: ErrorCode.McpToolNotAllowed } };
const jobs = async (parent = id) => (await t.call(listDelegationsOp, { id: parent })).body.items;
const files = (name: string) => ({
  source: `---\nname: ${name}\ndescription: Check records\n---\nInstructions for ${name}`,
  files: [{ path, data: Buffer.from(`process.stdout.write('ran ${name}')`).toString('base64') }],
});
async function create(name: string, projectId?: string) {
  return (await t.call(createSkillOp, { ...files(name), projectId })).body.id;
}
async function send(skillIds: string[], conversation = id) {
  const done = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === conversation && !c.busy);
  const sent = await t.call(sendAssistantMessageOp, {
    id: conversation,
    text: '分工核对',
    skillIds,
    context: { page: AssistantPage.Home, params: {} },
  });
  expect(sent.status, sent.raw.body).toBe(200);
  await done;
}
function calls(childId: string) {
  const { sessionId } = t.app.services.assistant.contextSource(childId);
  return t.fake.toolCalls.filter((call) => call.sessionId === sessionId);
}

async function idle(conversation: string, turns = 1) {
  const current = t.app.services.assistant.get(conversation);
  if (current.busy || current.usage.turns < turns)
    await waitForEvent(
      t.app.events,
      ServerEventType.AssistantUpdated,
      (c) => c.id === conversation && !c.busy && c.usage.turns >= turns,
    );
}

async function child(goal: string, parent = id) {
  const item = (await jobs(parent)).find((j) => j.goal === goal);
  if (!item) throw new Error(`Missing delegation: ${goal}`);
  await idle(item.childId);
  return item.childId;
}

beforeEach(async () => {
  t = await createTestApp();
  projectId = (await addProject(t, { files: { 'sample.txt': 'record' } })).project.id;
  id = (
    await t.call(openDevelopmentConversationOp, {
      projectId,
      kind: Kind.Direct,
      agentId: Role.Build,
      permissionMode: PermissionMode.Full,
    })
  ).body.id;
  await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1 });
});
afterEach(() => t.close());

it('同轮按子任务指定不同的必读包，Build 直接跑脚本，只读仍受限，省略时不继承', async () => {
  const a = await create('report-a');
  const b = await create('report-b');
  t.fake.enqueue(
    script()
      .callAppTool(Tool.SessionSpawn, { goal: '输出检查', role: Role.Build, skillNames: ['report-a'] })
      .callAppTool(Tool.SessionSpawn, { goal: '资料检查', skillNames: ['report-b'] })
      .callAppTool(Tool.SessionSpawn, { goal: '独立检查' }),
  );
  t.fake.enqueue(script().callAppTool(skill, run('report-a')).callAppTool(skill, load('report-b')).text('输出完成'), {
    title: '输出检查',
  });
  t.fake.enqueue(script().callAppTool(skill, load('report-b')).callAppTool(skill, run('report-b')).text('资料已读'), {
    title: '资料检查',
  });
  t.fake.enqueue(script().callAppTool(skill, load('report-a')).text('独立完成'), { title: '独立检查' });
  t.fake.enqueue(script().text('已汇总'));
  await send([a, b]);
  expect(calls(id)).toMatchObject([{ isError: false }, { isError: false }, { isError: false }]);
  const writer = await child('输出检查');
  expect(calls(writer)).toMatchObject([{ result: { stdout: 'ran report-a', version: 1 } }, denied]);
  expect(calls(await child('资料检查'))).toMatchObject([{ result: { content: 'Instructions for report-b' } }, denied]);
  expect(calls(await child('独立检查'))).toMatchObject([denied]);
  const prompt = t.fake.prompts.find((p) => p.sessionId === calls(writer)[0]?.sessionId);
  expect(prompt?.system).toContain('Instructions for report-a');
  expect(prompt?.system).not.toContain('report-b');
  const history = t.app.services.assistant.history(writer).entries;
  expect(history.some((e) => e.kind === TranscriptEntryKind.System && e.data.skill?.id === a)).toBe(true);
  await idle(id, 2);
  t.fake.enqueue(script().callAppTool(skill, load('report-a')), { title: '输出检查' });
  await send([], writer);
  expect(calls(writer).at(-1)).toMatchObject(denied);
});

it('自动候选只在实际加载后可带入；跨项目、未选和伪造引用都不能启动部分委派', async () => {
  const other = await addProject(t);
  const local = await create('project-doc', projectId);
  await create('unused');
  const auto = await create('auto-report');
  await t.call(setSkillScopeOp, { id: auto, assistantEnabled: true, assistantAuto: true, bindings: [] });
  const goal = '检查';
  const skillNames = ['auto-report'];
  t.fake.enqueue(
    script()
      .callAppTool(skill, { action: 'list' })
      .callAppTool(Tool.SessionSpawn, { goal, skillNames })
      .callAppTool(Tool.SessionSpawn, { goal, skillNames: ['project-doc', 'unused'] })
      .callAppTool(Tool.SessionSpawn, { goal, projectId: other.project.id, skillNames: ['project-doc'] })
      .callAppTool(Tool.SessionSpawn, { goal, skills: [{ id: local, name: 'project-doc', version: 1 }] })
      .callAppTool(skill, load('auto-report'))
      .callAppTool(Tool.SessionSpawn, { goal, skillNames }),
  );
  t.fake.enqueue(script().callAppTool(skill, load('auto-report')).text('完成'));
  t.fake.enqueue(script().text('已汇总'));
  await send([local]);
  expect(calls(id)).toMatchObject([
    { isError: false },
    denied,
    denied,
    { isError: true },
    { isError: true },
    { isError: false },
    { isError: false },
  ]);
  expect(await jobs()).toHaveLength(1);
  expect(calls(await child(goal))).toMatchObject([{ result: { name: 'auto-report', version: 1 } }]);
  expect(t.fake.prompts[1]?.system).toContain('Instructions for auto-report');
  await idle(id, 2);
});

it('再次委派只能转交本次拿到的包，并按名称去重', async () => {
  const selected = await create('handoff');
  const other = await create('other');
  t.fake.enqueue(script().callAppTool(Tool.SessionSpawn, { goal: '分工', skillNames: ['handoff'] }));
  t.fake.enqueue(
    script()
      .callAppTool(Tool.SessionSpawn, { goal: '未获授权的子任务', skillNames: ['other'] })
      .callAppTool(Tool.SessionSpawn, { goal: '核对', skillNames: ['handoff', 'handoff'] })
      .text('已分工'),
    { title: '分工' },
  );
  t.fake.enqueue(script().callAppTool(skill, load('handoff')).text('完成'), { title: '核对' });
  t.fake.enqueue(script().text('已汇总'));
  await send([selected, other]);
  const middle = await child('分工');
  expect(calls(middle)).toMatchObject([denied, { isError: false }]);
  expect(await jobs(middle)).toHaveLength(1);
  const leaf = await child('核对', middle);
  expect(calls(leaf)).toMatchObject([{ result: { name: 'handoff', version: 1 } }]);
  const history = t.app.services.assistant.history(leaf).entries;
  expect(history.filter((e) => e.kind === TranscriptEntryKind.System && e.data.skill)).toHaveLength(1);
  await idle(id, 2);
});

async function propose(name: string) {
  const { project } = await addProject(t, { files: { 'sample.txt': 'other' } });
  const skillId = await create(name);
  const goal = '跨项目执行';
  t.fake.enqueue(
    script().callAppTool(Tool.SessionSpawn, {
      projectId: project.id,
      role: Role.Build,
      goal,
      skillNames: [name],
    }),
  );
  await send([skillId]);
  const [card] = (await t.call(listConfirmationsOp, { id })).body.items;
  if (!card) throw new Error('Missing delegation approval');
  expect(card.input.skills).toEqual([{ id: skillId, name, version: 1 }]);
  expect(await jobs()).toHaveLength(0);
  return { skillId, cardId: card.id, goal };
}

it('跨项目审批重启后按原版本执行，脚本和正文均不随库更新', async () => {
  const name = 'approved-package';
  const { skillId, cardId, goal } = await propose(name);
  const { dataDir, fake } = t;
  await t.close();
  t = await createTestApp({ dataDir, fake });
  expect((await t.call(updateSkillOp, { id: skillId, ...files('replacement') })).body.version).toBe(2);
  t.fake.enqueue(script().callAppTool(skill, run(name)).text('已执行'), { title: goal });
  expect((await t.call(confirmAssistantCallOp, { id: cardId })).body.result?.ok).toBe(true);
  const writer = await child(goal);
  expect(calls(writer)).toMatchObject([{ result: { stdout: 'ran approved-package', version: 1 } }]);
  const prompt = t.fake.prompts.find((p) => p.sessionId === calls(writer)[0]?.sessionId);
  expect(prompt?.system).toContain('Instructions for approved-package');
  await idle(id, 2);
});

it('等待委派审批时收回权限，确认后也不创建子会话', async () => {
  const { skillId, cardId } = await propose('disabled-package');
  await t.call(setSkillScopeOp, { id: skillId, assistantEnabled: false, bindings: [] });
  const result = (await t.call(confirmAssistantCallOp, { id: cardId })).body.result;
  expect(result).toMatchObject({ ok: false, error: { code: ErrorCode.SkillAssistantDisabled } });
  expect(await jobs()).toHaveLength(0);
  await idle(id, 2);
});

it('子会话追问期间，父级补充继续使用同一份资料，结束后普通来信不再带入', async () => {
  const name = 'followup';
  const skillId = await create(name);
  const goal = '核对版本';
  t.fake.enqueue(script().callAppTool(Tool.SessionSpawn, { goal, skillNames: [name] }));
  t.fake.enqueue(
    script().callAppTool(Tool.SessionSend, {
      targetSessionId: id,
      message: '核对哪份？',
      expectReply: true,
    }),
  );
  await send([skillId]);
  const reader = await child(goal);
  await idle(id, 2);
  expect((await jobs())[0]?.finishedAt).toBeNull();
  t.fake.enqueue(script().callAppTool(skill, load(name)).text('已处理独立提醒'));
  t.app.services.assistant.deliverInternalMessage(reader, '独立提醒', { kind: 'schedule', sourceId: 'daily' });
  await idle(reader, 2);
  expect(calls(reader).at(-1)).toMatchObject(denied);
  expect((await t.call(updateSkillOp, { id: skillId, ...files('renamed') })).body.version).toBe(2);
  const reply = (message: string) => script().callAppTool(Tool.SessionSend, { targetSessionId: reader, message });
  t.fake.enqueue(reply('第一份'));
  t.fake.enqueue(script().callAppTool(skill, load(name)).text('核查完毕'), { title: goal });
  await send([]);
  await idle(reader, 3);
  expect(calls(reader).at(-1)).toMatchObject({ result: { name, version: 1 } });
  await idle(id, 4);
  expect((await jobs())[0]?.finishedAt).not.toBeNull();
  t.fake.enqueue(reply('新问题'));
  t.fake.enqueue(script().callAppTool(skill, load(name)), { title: goal });
  await send([]);
  await idle(reader, 4);
  expect(calls(reader).at(-1)).toMatchObject(denied);
});

it('下级按自身权限加载手选内置指南，不能带入个人工作台', async () => {
  const charts = SkillName.AssistantCharts;
  const personal = SkillName.Workbench;
  t.fake.enqueue(
    script()
      .callAppTool(Tool.SessionSpawn, { goal: '个人', role: Role.Build, skillNames: [personal] })
      .callAppTool(Tool.SessionSpawn, { goal: '图表', role: Role.Build, skillNames: [charts] }),
  );
  t.fake.enqueue(script().text('已查阅'));
  await send([builtinSkillId(charts), builtinSkillId(personal)]);
  expect(calls(id)).toMatchObject([{ isError: true }, { isError: false }]);
  await child('图表');
  expect(t.fake.prompts[1]?.system).toContain(`Required built-in guide: ${charts}`);
  expect(t.fake.prompts[1]?.system).not.toContain(personal);
  expect(await jobs()).toHaveLength(1);
  await idle(id, 2);
});

it('批准 Build 委派后，脚本仍需子会话单独审批，拒绝后不能执行', async () => {
  const name = 'check-approval';
  const goal = '运行报告';
  await t.call(setConversationPermissionModeOp, { id, permissionMode: PermissionMode.Ask });
  t.fake.enqueue(script().callAppTool(Tool.SessionSpawn, { goal, role: Role.Build, skillNames: [name] }));
  await send([await create(name)]);
  const [card] = (await t.call(listConfirmationsOp, { id })).body.items;
  if (!card) throw new Error('Missing Build approval');
  t.fake.enqueue(script().callAppTool(skill, run(name)).text('已停止'), { title: goal });
  const waiting = waitForEvent(
    t.app.events,
    ServerEventType.AssistantUpdated,
    (c) => c.delegationParentId === id && c.pendingPermissions.length === 1,
  );
  expect((await t.call(confirmAssistantCallOp, { id: card.id })).body.result?.ok).toBe(true);
  const child = await waiting;
  const [permission] = child.pendingPermissions;
  if (!permission) throw new Error('Missing script approval');
  expect(permission.patterns).toContain(`${name} · v1`);
  expect(calls(child.id)).toHaveLength(0);
  await t.call(replyAssistantPermissionOp, {
    id: child.id,
    permissionId: permission.permissionId,
    reply: PermissionDecision.Reject,
  });
  await idle(child.id);
  expect(calls(child.id)).toMatchObject([denied]);
  await idle(id, 2);
});

it('委派排队期间撤销自动发现，不将原候选当成用户手选的包继续发送', async () => {
  const name = 'queued-check';
  const skillId = await create(name);
  const scope = { id: skillId, assistantEnabled: true, bindings: [] };
  await t.call(setSkillScopeOp, { ...scope, assistantAuto: true });
  const queued = waitForEvent(
    t.app.events,
    ServerEventType.AssistantUpdated,
    (c) => c.delegationParentId === id && c.queuePosition !== null,
  );
  t.fake.enqueue(
    script()
      .callAppTool(skill, load(name))
      .callAppTool(Tool.SessionSpawn, { goal: '待核对', skillNames: [name] })
      .hang(),
  );
  await t.call(sendAssistantMessageOp, { id, text: '派发', context: { page: AssistantPage.Home, params: {} } });
  const next = await queued;
  await t.call(setSkillScopeOp, { ...scope, assistantAuto: false });
  await t.call(abortAssistantOp, { id });
  await idle(next.id);
  expect((await jobs())[0]?.outcome).toBe(AssistantTurnStatus.Failed);
  expect(t.fake.prompts.some((p) => p.text.includes('待核对'))).toBe(false);
  await idle(id, 2);
});
