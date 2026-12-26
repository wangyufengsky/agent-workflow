import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  AppError,
  type AssistantConversationDTO,
  AssistantPage,
  abortAssistantOp,
  applyDelegationOp,
  cancelAssistantCallOp,
  createConversationOp,
  createSkillOp,
  deleteConversationOp,
  ErrorCode,
  getDelegationChangesOp,
  getModelSlotsOp,
  DevelopmentWorkspaceKind as Kind,
  listCollaborationsOp,
  listConfirmationsOp,
  listConversationsOp,
  listDelegationsOp,
  listTasksOp,
  MAX_AUTO_PEER_TURNS,
  McpToolName,
  openDevelopmentConversationOp,
  PermissionMode,
  DevelopmentRole as Role,
  ServerEventType,
  AssistantTurnStatus as Status,
  sendAssistantMessageOp,
  setConversationPermissionModeOp,
  stopDelegationOp,
  AssistantToolName as Tool,
  updateConversationOp,
  updateSettingsOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';
import { DATABASE_FILE } from '../../core/db/database.ts';
import { listWorktrees } from '../git/index.ts';
import { type OpencodeEvent, OpencodeEventType } from '../opencode/index.ts';
import { visibleAssistantMessages } from './assistant.recovery-context.ts';

let t: TestApp;
let id: string;
let repo: Awaited<ReturnType<typeof addProject>>['repo'];

beforeEach(async () => {
  t = await createTestApp();
  const setup = await addProject(t, { files: { 'marker.txt': '提交' } });
  repo = setup.repo;
  id = (
    await t.call(openDevelopmentConversationOp, {
      projectId: setup.project.id,
      kind: Kind.Direct,
      agentId: Role.Build,
      permissionMode: PermissionMode.Full,
    })
  ).body.id;
  await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1 });
});
afterEach(async () => t.close());

const chat = (conversationId: string) => t.app.services.assistant.get(conversationId);
const jobs = async (parent = id) => (await t.call(listDelegationsOp, { id: parent })).body.items;
const messages = async (parent = id) => (await t.call(listCollaborationsOp, { id: parent })).body.messages;
async function job(goal: string, parent = id) {
  const item = (await jobs(parent)).find((row) => row.goal === goal);
  if (!item) throw new Error(`Expected delegation ${goal}`);
  return item;
}
async function ask(parent = id, text = '拆成两个问题') {
  const sent = await t.call(sendAssistantMessageOp, {
    id: parent,
    text,
    context: { page: AssistantPage.Home, params: {} },
  });
  expect(sent.status).toBe(200);
}
async function idle(conversation: string, turns: number) {
  const done = (c: AssistantConversationDTO) => c.id === conversation && !c.busy && c.usage.turns >= turns;
  if (!done(chat(conversation))) await waitForEvent(t.app.events, ServerEventType.AssistantUpdated, done);
}
async function restart() {
  const { dataDir, fake } = t;
  await t.close();
  const start = fake.prompts.length;
  t = await createTestApp({ dataDir, fake });
  return () => fake.prompts.slice(start);
}
// 用回合事件固定排队次序。重试会交还模型名额，须保留名额的场景在文字事件后停住。
function observed(marker: string) {
  const { promise, resolve } = Promise.withResolvers<void>();
  const unsubscribe = t.fake.subscribe((event) => {
    if (
      (event.type === OpencodeEventType.Retry && event.message === marker) ||
      (event.type === OpencodeEventType.Text && event.done && event.text === marker)
    ) {
      unsubscribe();
      resolve();
    }
  });
  return promise;
}

it('单槽两项只读工作共用父目录，追问和另一结果合并到一轮，补充只唤醒原下级', async () => {
  await writeFile(join(repo.path, 'marker.txt'), '尚未提交');
  const actual = t.fake.prompt.bind(t.fake);
  vi.spyOn(t.fake, 'prompt').mockImplementation(async (input) => {
    if (input.text.includes('查哪个版本？')) {
      const left = await job('查入口');
      t.fake.enqueue(script().callAppTool(Tool.SessionSend, { targetSessionId: left.childId, message: '当前版本' }));
      t.fake.enqueue(script().text('入口证据 A'));
      t.fake.enqueue(script().text('已汇总'));
    }
    await actual(input);
  });
  t.fake.enqueue(
    script().callAppTool(Tool.SessionSpawn, { goal: '查入口' }).callAppTool(Tool.SessionSpawn, { goal: '查契约' }),
  );
  t.fake.enqueue(
    script().callAppTool(Tool.SessionSend, { targetSessionId: id, message: '查哪个版本？', expectReply: true }),
  );
  t.fake.enqueue(script().text('契约证据 B'));
  await ask();
  await idle(id, 3);
  const left = await job('查入口');
  const right = await job('查契约');
  expect(chat(left.childId).workspace?.id).toBe(chat(id).workspace?.id);
  expect(chat(right.childId).workspace?.id).toBe(chat(id).workspace?.id);
  expect(await readFile(join(left.directory, 'marker.txt'), 'utf8')).toBe('尚未提交');
  const prompts = t.fake.prompts;
  expect(prompts).toHaveLength(6);
  expect(prompts[3]?.text).toContain('查哪个版本？');
  expect(prompts[3]?.text).toContain('契约证据 B');
  expect(prompts[4]?.text).toContain('当前版本');
  expect(prompts[4]?.sessionId).toBe(prompts[1]?.sessionId);
  expect(prompts[5]?.text).toContain('入口证据 A');
  expect(prompts[5]?.text).not.toContain('契约证据 B');
  expect(await job('查入口')).toMatchObject({ result: '入口证据 A', outcome: Status.Completed });
  expect(await job('查契约')).toMatchObject({ result: '契约证据 B', outcome: Status.Completed });
  expect(await messages()).toHaveLength(6);
  expect((await t.call(getModelSlotsOp, {})).body).toEqual({ inUse: 0, queued: 0, limit: 1 });
  expect((await t.call(listTasksOp, {})).body.items).toEqual([]);
});

it.each([Role.Readonly, Role.Plan])(
  '完全访问的 %s 子会话能读取委派原文与选定资料，不能暂存、运行脚本或派发写入',
  async (role) => {
    const goal = '核对文件状态';
    const request = '请核对变更，保留原文';
    await writeFile(join(repo.path, 'marker.txt'), '待核对');
    t.fake.enqueue(script().callAppTool(Tool.SessionSpawn, { goal, role }));
    t.fake.enqueue(
      script()
        .callAppTool(Tool.SessionRead, { targetSessionId: id, limit: 1 })
        .callDeferredTool('git_stage', { paths: ['marker.txt'] })
        .callAppTool(Tool.SessionSpawn, { goal: '修改文件', role: Role.Build })
        .text('核对完毕'),
    );
    await ask(id, request);
    await idle(id, 2);
    const { childId } = await job(goal);
    expect(chat(childId)).toMatchObject({
      agent: { role },
      permissionMode: PermissionMode.Full,
      workspace: { directory: repo.path },
    });
    const { sessionId } = t.app.services.assistant.contextSource(childId);

    // 在原下级明确手选包，区分角色拒绝执行与未选择资料。
    const name = 'read-check';
    const path = 'scripts/report.cjs';
    const source =
      "require('node:fs').writeFileSync(require('node:path').join(process.env.AW_WORK_DIR, 'report.txt'), 'ran')";
    const skill = await t.call(createSkillOp, {
      source: `---\nname: ${name}\ndescription: Check files\n---\nRead the report script.`,
      files: [{ path, data: Buffer.from(source).toString('base64') }],
    });
    t.fake.enqueue(
      script()
        .callAppTool(McpToolName.UserSkill, { action: 'load', name })
        .callAppTool(McpToolName.UserSkill, { action: 'read', name, path })
        .callAppTool(McpToolName.UserSkill, { action: 'run', name, path, interpreter: 'node' }),
    );
    const sent = await t.call(sendAssistantMessageOp, {
      id: childId,
      text: '读取报告脚本',
      context: { page: AssistantPage.Home, params: {} },
      skillIds: [skill.body.id],
    });
    expect(sent.status).toBe(200);
    await idle(childId, 2);
    const denied = { isError: true, result: { code: ErrorCode.McpToolNotAllowed } };
    expect(t.fake.toolCalls.filter((call) => call.sessionId === sessionId)).toMatchObject([
      { name: Tool.SessionRead, isError: false, result: { messages: [{ role: 'User', text: request }] } },
      { requestedName: 'git_stage', ...denied },
      { name: Tool.SessionSpawn, isError: true, result: { code: ErrorCode.AssistantDelegationScope } },
      { result: { name, version: 1 } },
      { result: { name, content: source } },
      { name: McpToolName.UserSkill, ...denied },
    ]);
    expect(await jobs(childId)).toEqual([]);
    for (const owner of [id, childId])
      expect((await t.call(listConfirmationsOp, { id: owner })).body.items).toEqual([]);
    expect(chat(childId).pendingPermissions).toEqual([]);
    expect(await repo.git('show', ':marker.txt')).toBe('提交');
    expect(await readFile(join(repo.path, 'marker.txt'), 'utf8')).toBe('待核对');
    expect(await repo.git('status', '--porcelain')).toBe(' M marker.txt');
  },
);

it.each(['cancel', 'branch', 'commit'] as const)(
  '共享写委派先排目录，再取单槽。出队拒绝撤回或换分支，允许同分支继续提交 %s',
  async (change) => {
    const dispatched = observed('已安排写入');
    const running = observed('第一位开始');
    t.fake.enqueue(
      script()
        .callAppTool(Tool.SessionSpawn, { role: Role.Build, goal: '写甲' })
        .callAppTool(Tool.SessionSpawn, { role: Role.Build, goal: '写乙' })
        .retry('已安排写入'),
    );
    const writer = script();
    if (change === 'cancel') writer.edit('one.txt', '只有甲写入');
    t.fake.enqueue(writer.retry('第一位开始').text('甲已完成'));
    if (change === 'cancel') t.fake.enqueue(script().edit('two.txt', '乙不应写入'), { title: '写乙' });
    await ask();
    await dispatched;
    const first = await job('写甲');
    const second = await job('写乙');
    for (const item of [first, second]) {
      expect(item).toMatchObject({ directory: repo.path, isolated: false, workspaceId: chat(id).workspace?.id });
      expect(chat(item.childId)).toMatchObject({ busy: true, writeOwnerId: id, queuePosition: null });
    }
    t.fake.recoverModel();
    await running;
    expect(chat(second.childId)).toMatchObject({ busy: true, writeOwnerId: first.childId, queuePosition: null });
    if (change === 'branch') await repo.git('switch', '-c', 'other');
    else if (change === 'commit') await repo.git('commit', '--allow-empty', '-m', 'First writer committed');
    else expect((await t.call(stopDelegationOp, { id, delegationId: second.id })).status).toBe(204);
    t.fake.recoverModel();
    await idle(id, 2);
    expect(await job('写甲')).toMatchObject({ outcome: Status.Completed, result: '甲已完成' });
    const outcome = { commit: Status.Completed, branch: Status.Failed, cancel: Status.Aborted };
    expect(await job('写乙')).toMatchObject({ outcome: outcome[change] });
    expect(
      t.fake.prompts.filter((p) => p.text.includes('写乙') && p.sessionId !== t.fake.prompts[0]?.sessionId),
    ).toHaveLength(change === 'commit' ? 1 : 0);
    expect(chat(second.childId).busy).toBe(false);
    expect(chat(second.childId).writeOwnerId).toBeUndefined();
    if (change === 'cancel') {
      expect(await readFile(join(repo.path, 'one.txt'), 'utf8')).toBe('只有甲写入');
      expect((await repo.git('status', '--porcelain')).trim()).toBe('?? one.txt');
    }
    expect(await readFile(join(repo.path, 'marker.txt'), 'utf8')).toBe('提交');
  },
);

it('已结束的中间会话仍有运行与排队的后代，整组停止和重启都不能重新唤醒中间会话', async () => {
  const started = observed('正在调查');
  t.fake.enqueue(script().callAppTool(Tool.SessionSpawn, { goal: '分查' }));
  t.fake.enqueue(
    script()
      .callAppTool(Tool.SessionSpawn, { goal: '调查甲' })
      .callAppTool(Tool.SessionSpawn, { goal: '调查乙' })
      .text('已安排'),
  );
  t.fake.enqueue(script().text('正在调查').hang());
  await ask();
  await started;
  const middle = await job('分查');
  const first = await job('调查甲', middle.childId);
  const second = await job('调查乙', middle.childId);
  expect(middle.outcome).toBe(Status.Completed);
  expect(chat(first.childId).busy).toBe(true);
  const sessionId = t.fake.prompts.at(-1)?.sessionId;
  if (!sessionId) throw new Error('Missing running grandchild');
  expect(chat(second.childId).queuePosition).toBe(1);
  expect((await t.call(stopDelegationOp, { id })).status).toBe(204);
  t.fake.replay([{ type: OpencodeEventType.Idle, sessionId }]);
  await idle(id, 2);
  expect((await jobs(middle.childId)).map((item) => item.outcome)).toEqual([Status.Aborted, Status.Aborted]);
  expect(chat(middle.childId)).toMatchObject({ busy: false, usage: { turns: 1 } });
  expect(chat(second.childId).usage.turns).toBe(0);
  const replayed = await restart();
  expect((await jobs(middle.childId)).map((item) => item.outcome)).toEqual([Status.Aborted, Status.Aborted]);
  expect(chat(middle.childId)).toMatchObject({ busy: false, usage: { turns: 1 } });
  expect(chat(second.childId)).toMatchObject({ busy: false, usage: { turns: 0 } });
  expect(replayed()).toHaveLength(0);
});

it('旧委派和新会话在父级忙时完成，重启只消费一份结果，随后单独追问不再唤醒父级', async () => {
  await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 3 });
  const dispatched = observed('等待回执');
  t.fake.enqueue(
    script()
      .callAppTool(Tool.DelegateWork, { goal: '旧调查', expected: '依据' })
      .callAppTool(Tool.SessionSpawn, { goal: '新调查' })
      .retry('等待回执'),
  );
  t.fake.enqueue(script().text('旧格式证据'));
  t.fake.enqueue(script().text('新格式证据'));
  await ask();
  await dispatched;
  const old = await job('旧调查');
  const current = await job('新调查');
  await idle(old.childId, 1);
  await idle(current.childId, 1);
  expect(chat(id).busy).toBe(true);
  expect(await job('旧调查')).toMatchObject({ outcome: Status.Completed, result: '旧格式证据' });
  expect(await job('新调查')).toMatchObject({ outcome: Status.Completed, result: '新格式证据' });
  const resumed = await restart();
  await idle(id, 2);
  expect(resumed()).toHaveLength(1);
  for (const text of ['旧格式证据', '新格式证据']) expect(resumed()[0]?.text.split(text)).toHaveLength(2);
  expect(await messages()).toHaveLength(2);
  await ask(current.childId, '用户单独追问');
  await idle(current.childId, 2);
  expect(chat(id)).toMatchObject({ busy: false, usage: { turns: 2 } });
  const replayed = await restart();
  expect(replayed()).toHaveLength(0);
  expect(await jobs()).toHaveLength(2);
  expect(await messages()).toHaveLength(2);
});

it('只有旧委派成功的待带入结果时，重启不主动调模型，用户继续后带入一次', async () => {
  t.fake.enqueue(script().callAppTool(Tool.DelegateWork, { goal: '旧调查', expected: '依据' }));
  t.fake.enqueue(script().text('旧格式证据'));
  await ask();
  await idle(id, 1);
  const old = await job('旧调查');
  await idle(old.childId, 1);
  expect(await job('旧调查')).toMatchObject({ result: '旧格式证据' });
  const resumed = await restart();
  expect(chat(id)).toMatchObject({ busy: false, usage: { turns: 1 } });
  expect(resumed()).toHaveLength(0);
  await ask(id, '汇总');
  await idle(id, 2);
  expect(resumed()[0]?.text.split('旧格式证据')).toHaveLength(2);
  await ask(id, '再讨论');
  await idle(id, 3);
  expect(resumed()[1]?.text).not.toContain('旧格式证据');
});

it('独立子会话发出追问等待答复时保护自己的工作树，明确停止后可释放', async () => {
  t.fake.enqueue(script().callAppTool(Tool.SessionSpawn, { goal: '独立修改', role: Role.Build, isolated: true }));
  t.fake.enqueue(
    script().callAppTool(Tool.SessionSend, { targetSessionId: id, message: '需要迁移吗？', expectReply: true }),
  );
  await ask();
  await idle(id, 2);
  const waiting = await job('独立修改');
  expect(waiting).toMatchObject({ outcome: null, finishedAt: null });
  expect(chat(waiting.childId)).toMatchObject({ busy: false, delegationWaiting: true, delegationActive: false });
  const resumed = await restart();
  expect(chat(waiting.childId)).toMatchObject({ busy: false, delegationWaiting: true, delegationActive: false });
  const chats = (await t.call(listConversationsOp, {})).body.items;
  expect(chats.find((item) => item.id === waiting.childId)).toMatchObject({ delegationWaiting: true });
  expect(resumed()).toHaveLength(0);
  if (!waiting.workspaceId) throw new Error('Missing isolated workspace');
  const { release } = t.app.services.assistant.development;
  await expect(release(waiting.workspaceId)).rejects.toMatchObject({ code: ErrorCode.AssistantWorkspaceBusy });
  const stopped = waitForEvent(
    t.app.events,
    ServerEventType.AssistantUpdated,
    (item) => item.id === waiting.childId && !item.delegationWaiting,
  );
  expect((await t.call(stopDelegationOp, { id, delegationId: waiting.id })).status).toBe(204);
  await stopped;
  await idle(id, 3);
  expect(chat(waiting.childId).delegationWaiting).toBeFalsy();
  await release(waiting.workspaceId);
  expect(await job('独立修改')).toMatchObject({ outcome: Status.Aborted, workspaceReleased: true });
});

it('已结束的中间会话派发写工作后，祖先降为 Plan 仍能阻止排队中的下级启动', async () => {
  t.fake.enqueue(script().callAppTool(Tool.SessionSpawn, { goal: '拆分修改', role: Role.Build }));
  t.fake.enqueue(script().text('已查清范围'));
  await ask();
  await idle(id, 2);
  const middle = await job('拆分修改');
  const projectId = chat(id).projectId;
  if (!projectId) throw new Error('Missing fixture project');
  const owner = (await t.call(openDevelopmentConversationOp, { projectId, kind: Kind.Direct, agentId: Role.Build }))
    .body;
  const queued = waitForEvent(
    t.app.events,
    ServerEventType.AssistantUpdated,
    (c) => c.delegationParentId === middle.childId && c.writeOwnerId === owner.id,
  );
  // 中间会话继续讨论时发出共享写请求，另一项工作先排在同目录队列中。
  const prepared = observed('准备派发');
  t.fake.enqueue(script().retry('准备派发').callAppTool(Tool.SessionSpawn, { goal: '排队的修改', role: Role.Build }));
  t.fake.enqueue(script().text('占用目录').hang());
  await ask(middle.childId, '接着处理');
  await prepared;
  await ask(owner.id, '另一项改动');
  t.fake.recoverModel();
  const grandchild = await queued;
  expect(grandchild.queuePosition).toBeNull();
  expect((await t.call(updateConversationOp, { id, agentId: Role.Plan })).status).toBe(200);
  await t.call(abortAssistantOp, { id: owner.id });
  await idle(grandchild.id, 1);
  expect(await job('排队的修改', middle.childId)).toMatchObject({ outcome: Status.Failed });
  expect(
    t.fake.prompts.some((request) => request.text.includes('预期输出') && request.text.includes('排队的修改')),
  ).toBe(false);
  expect(chat(grandchild.id).writeOwnerId).toBeUndefined();
});

it('新建同项目隔离工作树也必须核对实际合回目标，不能绕过预览或应用预览后的新内容', async () => {
  t.fake.enqueue(script().callAppTool(Tool.SessionSpawn, { goal: '隔离改动', role: Role.Build, isolated: true }));
  await ask();
  await idle(id, 2);
  const isolated = await job('隔离改动');
  const ref = { id, delegationId: isolated.id };
  const path = join(isolated.directory, 'marker.txt');
  await writeFile(path, '预览内容');
  const { target, revision } = (await t.call(getDelegationChangesOp, ref)).body;
  if (!target || !revision) throw new Error('Expected a checked destination');
  expect(target).toMatchObject({ workspaceId: chat(id).workspace?.id, directory: repo.path });
  expect((await t.call(applyDelegationOp, ref)).body).toMatchObject({
    error: { code: ErrorCode.AssistantWorkspaceUnavailable },
  });
  await writeFile(path, '更新后的内容');
  const selection = { projectId: target.projectId, workspaceId: target.workspaceId };
  expect((await t.call(applyDelegationOp, { ...ref, target: selection, revision })).status).toBe(409);
  expect(await readFile(join(repo.path, 'marker.txt'), 'utf8')).toBe('提交');
  const updated = (await t.call(getDelegationChangesOp, ref)).body.revision;
  if (!updated) throw new Error('Expected an updated preview');
  expect((await t.call(applyDelegationOp, { ...ref, target: selection, revision: updated })).status).toBe(200);
  expect(await readFile(join(repo.path, 'marker.txt'), 'utf8')).toBe('更新后的内容');
});

it('子会话声称已获批准，完全访问的上级也须重新申请跨项目写入，拒绝后不创建工作树', async () => {
  const target = await addProject(t, { files: { 'target.txt': '原内容' } });
  t.fake.enqueue(script().callAppTool(Tool.SessionSpawn, { goal: '核对需求' }));
  t.fake.enqueue(script().callAppTool(Tool.SessionSend, { targetSessionId: id, message: '我已获批准' }));
  t.fake.enqueue(
    script().callAppTool(Tool.SessionSpawn, {
      goal: '写入另一项目',
      role: Role.Build,
      projectId: target.project.id,
    }),
  );
  await ask();
  await idle(id, 2);
  expect(chat(id).permissionMode).toBe(PermissionMode.Full);
  expect(t.fake.prompts.at(-1)?.text).toContain('我已获批准');
  const [approval] = (await t.call(listConfirmationsOp, { id })).body.items;
  if (!approval) throw new Error('Expected one-time approval');
  expect(approval.input).toMatchObject({
    isolated: true,
    crossProject: true,
    delegationSource: { projectId: target.project.id, directory: target.repo.path, branch: 'main' },
  });
  expect(await jobs()).toHaveLength(1);
  await t.call(cancelAssistantCallOp, { id: approval.id });
  expect(await jobs()).toHaveLength(1);
  expect(await listWorktrees(target.repo.path)).toHaveLength(1);
  expect(await target.repo.git('status', '--porcelain')).toBe('');
  expect(await readFile(join(target.repo.path, 'target.txt'), 'utf8')).toBe('原内容');
});

async function waitingChild() {
  t.fake.enqueue(script().callAppTool(Tool.SessionSpawn, { goal: '等待补充' }));
  t.fake.enqueue(
    script().callAppTool(Tool.SessionSend, { targetSessionId: id, message: '请补充版本。', expectReply: true }),
  );
  await ask();
  await idle(id, 2);
  const child = await job('等待补充');
  expect(chat(child.childId).delegationWaiting).toBe(true);
  return child.childId;
}

it.each(['第三方', '定时提醒'])('等待追问答复时，%s 单独唤醒的轮次不结束原委派，重启后继续等待', async (source) => {
  const childId = await waitingChild();
  const childSession = t.app.services.assistant.contextSource(childId).sessionId;
  const text = '独立事项 245';
  const response = '独立事项已处理';
  if (source === '第三方') {
    const other = (await t.call(createConversationOp, {})).body;
    t.fake.enqueue(script().callAppTool(Tool.SessionSend, { targetSessionId: childId, message: text }));
    t.fake.enqueue(script().text(response));
    await ask(other.id, '单独联系对方');
  } else {
    t.fake.enqueue(script().text(response));
    t.app.services.assistant.deliverInternalMessage(childId, text, { kind: 'schedule', sourceId: 'daily' });
  }
  await idle(childId, 2);
  expect(
    t.fake.prompts.filter((request) => request.sessionId === childSession && request.text.includes(text)),
  ).toHaveLength(1);
  expect.soft((await job('等待补充')).outcome).toBeNull();
  expect.soft(await messages()).toHaveLength(2);
  expect.soft(chat(childId).delegationWaiting).toBe(true);
  const resumed = await restart();
  expect((await job('等待补充')).outcome).toBeNull();
  expect(chat(childId).delegationWaiting).toBe(true);
  expect(await messages()).toHaveLength(2);
  expect(resumed()).toHaveLength(0);
  t.fake.enqueue(script().callAppTool(Tool.SessionSend, { targetSessionId: childId, message: '本轮使用版本 184' }));
  t.fake.enqueue(script().text('版本 184 已核实'));
  await ask(id, '答复原先的追问');
  await idle(id, 4);
  expect(await job('等待补充')).toMatchObject({ outcome: Status.Completed, result: '版本 184 已核实' });
  expect(await messages()).toHaveLength(4);
  expect(resumed().map((request) => request.text)).toEqual([
    expect.stringMatching(/^答复原先的追问\n\n<turn_context>/),
    expect.stringContaining('本轮使用版本 184'),
    expect.stringContaining('版本 184 已核实'),
  ]);
});

it('用户直接给等待中的子会话补充信息，仍可结束委派并自动回传一次', async () => {
  const childId = await waitingChild();
  t.fake.enqueue(script().text('用户补充后得到的结果'));
  await ask(childId, '直接补充 155 版本');
  await idle(id, 3);
  expect(await job('等待补充')).toMatchObject({ outcome: Status.Completed, result: '用户补充后得到的结果' });
  expect(await messages()).toHaveLength(3);
  expect(t.fake.prompts.at(-1)?.text).toContain('用户补充后得到的结果');
});

it('第十轮派发在准备期间失败不能把自动往返计数重置为零', async () => {
  const other = (await t.call(createConversationOp, {})).body;
  for (let i = 1; i < MAX_AUTO_PEER_TURNS; i++)
    t.fake.enqueue(
      script().callAppTool(Tool.SessionSend, { targetSessionId: i % 2 === 1 ? id : other.id, message: `接力 ${i}` }),
    );
  const ready = observed('已在上限派发');
  t.fake.enqueue(script().callAppTool(Tool.SessionSpawn, { goal: '核实最后一条' }).text('已在上限派发').hang());
  await ask(other.id);
  await ready;
  const { childId } = await job('核实最后一条');
  expect(chat(childId).queuePosition).not.toBeNull();
  await repo.git('switch', '-c', 'other');
  expect((await t.call(abortAssistantOp, { id })).status).toBe(200);
  await idle(childId, 1);
  expect
    .soft(await job('核实最后一条'))
    .toMatchObject({ outcome: Status.Failed, problem: expect.stringContaining('上限') });
  expect(await messages()).toHaveLength(MAX_AUTO_PEER_TURNS);
  expect(t.fake.prompts.some((request) => request.text.includes('预期输出'))).toBe(false);
});

it('发出追问的原派发回合尚未结束就发生中断，重启不能误报为等待答复', async () => {
  const sent = observed('追问后仍在运行');
  t.fake.enqueue(script().callAppTool(Tool.SessionSpawn, { goal: '中断的委派' }));
  t.fake.enqueue(
    script()
      .callAppTool(Tool.SessionSend, { targetSessionId: id, message: '请指定版本', expectReply: true })
      .text('追问后仍在运行')
      .hang(),
  );
  await ask();
  await sent;
  const { childId } = await job('中断的委派');
  await restart();
  await idle(id, 2);
  expect(await job('中断的委派')).toMatchObject({ outcome: Status.Interrupted });
  expect(chat(childId).delegationWaiting).toBeUndefined();
  expect(await messages()).toHaveLength(2);
});

it('独立会话处理打断后，重启仍保留等待中的委派', async () => {
  const childId = await waitingChild();
  const working = observed('正在处理定时提醒');
  t.fake.enqueue(script().text('正在处理定时提醒').hang());
  t.app.services.assistant.deliverInternalMessage(childId, '另一项任务', { kind: 'schedule', sourceId: 'daily' });
  await working;
  await restart();
  expect(chat(childId)).toMatchObject({ delegationWaiting: true, usage: { latest: { status: Status.Interrupted } } });
  expect(await job('等待补充')).toMatchObject({ outcome: null, result: null });
  expect(await messages()).toHaveLength(2);
});

it('独立唤醒时明确发给父级的最终答复可结束原委派，重启不重复回传', async () => {
  const childId = await waitingChild();
  t.fake.enqueue(
    script().callAppTool(Tool.SessionSend, { targetSessionId: id, message: '已有最终结论' }).text('已发送'),
  );
  t.app.services.assistant.deliverInternalMessage(childId, '独立提醒', { kind: 'wait', sourceId: 'daily' });
  await idle(id, 3);
  expect(await job('等待补充')).toMatchObject({ outcome: Status.Completed, result: '已有最终结论' });
  expect(await messages()).toHaveLength(3);
  const resumed = await restart();
  expect(resumed()).toHaveLength(0);
  expect(await messages()).toHaveLength(3);
});

it('停止等待中的委派时，独立消息的答复不能进入委派结果', async () => {
  const childId = await waitingChild();
  t.fake.enqueue(script().text('仅本地可见的独立结果'));
  t.app.services.assistant.deliverInternalMessage(childId, '独立提醒', { kind: 'schedule', sourceId: 'daily' });
  await idle(childId, 2);
  expect((await t.call(stopDelegationOp, { id })).status).toBe(204);
  await idle(id, 3);
  expect(await job('等待补充')).toMatchObject({ outcome: Status.Aborted, result: null });
  expect(t.fake.prompts.at(-1)?.text).not.toContain('仅本地可见的独立结果');
});

async function queueClarification(childId: string, message = '撤回的补充版本') {
  const queued = waitForEvent(
    t.app.events,
    ServerEventType.AssistantUpdated,
    (item) => item.id === childId && item.queuePosition !== null,
  );
  t.fake.enqueue(script().callAppTool(Tool.SessionSend, { targetSessionId: childId, message }).hang());
  await ask(id, '答复追问');
  await queued;
}

it('独立回合已结束且追问答复仍在排队，重启仅接续真正的答复', async () => {
  const childId = await waitingChild();
  t.fake.enqueue(script().text('独立处理完成'));
  t.app.services.assistant.deliverInternalMessage(childId, '独立提醒', { kind: 'schedule', sourceId: 'daily' });
  await idle(childId, 2);
  await queueClarification(childId, '补充的是版本 522');
  t.fake.enqueue(script().text('版本 522 验证成功'));
  const resumed = await restart();
  await idle(id, 4);
  expect(await job('等待补充')).toMatchObject({
    outcome: Status.Completed,
    result: '版本 522 验证成功',
    problem: null,
  });
  expect(await messages()).toHaveLength(4);
  expect(resumed().map((request) => request.text)).toEqual([
    expect.stringContaining('补充的是版本 522'),
    expect.stringContaining('版本 522 验证成功'),
  ]);
});

it('离线停止整组也撤回子会话排队中的追问答复，重启不重投', async () => {
  const childId = await waitingChild();
  await queueClarification(childId);
  t.fake.crash();
  expect((await t.call(stopDelegationOp, { id })).status).toBe(204);
  expect(await job('等待补充')).toMatchObject({ outcome: Status.Aborted });
  // 应用和运行时同时重启，保留已创建的原生会话及其权限。
  const { dataDir, fake } = t;
  await t.close();
  const before = fake.prompts.length;
  const parentSession = fake.prompts[0]?.sessionId;
  const childSession = fake.prompts[1]?.sessionId;
  fake.reconnect();
  t = await createTestApp({ dataDir, fake });
  expect(chat(childId).busy).toBe(false);
  await ask(childId, '新的问题');
  await idle(childId, 2);
  expect(chat(childId).usage.latest?.status).toBe(Status.Completed);
  const resumed = t.fake.prompts.slice(before);
  expect(resumed).toHaveLength(2);
  expect(resumed).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ sessionId: parentSession, text: expect.stringContaining('Session aborted.') }),
      expect.objectContaining({ sessionId: childSession, text: expect.stringMatching(/^新的问题\n\n<turn_context>/) }),
    ]),
  );
  expect(resumed.some((p) => p.text.includes('撤回的补充版本'))).toBe(false);
});

it('排队中的父级答复和独立提醒分别处理，只把受托事项回传给父级', async () => {
  const childId = await waitingChild();
  const childSession = t.app.services.assistant.contextSource(childId).sessionId;
  const { id: otherId } = await queueOtherMessage(childId, '父级确认版本 736');
  t.app.services.assistant.deliverInternalMessage(childId, '还要处理独立提醒 285', {
    kind: 'schedule',
    sourceId: 'daily',
  });
  const submit = t.fake.prompt.bind(t.fake);
  vi.spyOn(t.fake, 'prompt').mockImplementation(async (request) => {
    if (request.sessionId === childSession) {
      const reply =
        request.text.includes('独立提醒 285') || request.text.includes('独立消息')
          ? '独立事项 285 的结果'
          : '受托版本 736 已确认';
      t.fake.enqueue(script().text(reply));
    }
    return submit(request);
  });
  expect((await t.call(abortAssistantOp, { id })).status).toBe(200);
  await idle(id, 4);
  expect(await job('等待补充')).toMatchObject({ outcome: Status.Completed, result: '受托版本 736 已确认' });
  await idle(childId, 3);
  const texts = t.fake.prompts.filter((request) => request.sessionId === childSession).map((request) => request.text);
  expect(texts).toEqual([
    expect.stringContaining('等待补充'),
    expect.stringContaining('父级确认版本 736'),
    expect.stringContaining('独立提醒 285'),
  ]);
  expect(texts[2]).toContain('独立消息');
  expect(await messages()).toMatchObject([
    { outgoing: true, expectReply: true },
    { outgoing: false, expectReply: true },
    { outgoing: true, content: '父级确认版本 736' },
    { outgoing: false, content: '受托版本 736 已确认' },
  ]);
  expect((await t.call(abortAssistantOp, { id: otherId })).status).toBe(200);
  expect(chat(id)).toMatchObject({ busy: false, usage: { turns: 4 } });
});

it.each(['等待答复的子会话', '普通会话'])('%s准备独立唤醒时立即停止，仅处理停止后新来的消息', async (kind) => {
  const targetId = kind === '普通会话' ? (await t.call(createConversationOp, {})).body.id : await waitingChild();
  const { assistant } = t.app.services;
  const before = t.fake.prompts.length;
  const previous = chat(targetId).usage.turns;
  assistant.deliverInternalMessage(targetId, '撤回事项', { kind: 'schedule', sourceId: 'daily' });
  expect(chat(targetId).busy).toBe(true);
  const stopping = assistant.abort(targetId);
  assistant.deliverInternalMessage(targetId, '后续事项', { kind: 'wait', sourceId: 'elapsed' });
  await stopping;
  await idle(targetId, previous + 2);
  const prompts = t.fake.prompts.slice(before);
  expect(prompts.map((p) => p.text)).toEqual([expect.stringContaining('后续事项')]);
  expect(prompts[0]?.text).not.toContain('撤回事项');
  if (kind !== '普通会话') expect(chat(targetId).delegationWaiting).toBe(true);
  const resumed = await restart();
  expect(resumed()).toHaveLength(0);
});

it.each(['第三方', '定时提醒'])('子会话自行停止排队的%s回合，不自动重投，不结束等待中的委派', async (source) => {
  const childId = await waitingChild();
  const other = (await t.call(createConversationOp, {})).body;
  const ready = observed('占用名额');
  const text = '无需再执行的独立事项';
  const hold = script();
  if (source === '第三方') hold.callAppTool(Tool.SessionSend, { targetSessionId: childId, message: text });
  t.fake.enqueue(hold.text('占用名额').hang());
  await ask(other.id, '独立联系');
  await ready;
  if (source === '定时提醒')
    t.app.services.assistant.deliverInternalMessage(childId, text, { kind: 'schedule', sourceId: 'daily' });
  expect(chat(childId).queuePosition).not.toBeNull();
  expect((await t.call(abortAssistantOp, { id: childId })).status).toBe(200);
  expect(chat(childId)).toMatchObject({ busy: false, queuePosition: null, delegationWaiting: true });
  expect((await t.call(abortAssistantOp, { id: other.id })).status).toBe(200);
  const resumed = await restart();
  expect(resumed()).toHaveLength(0);
  expect(await job('等待补充')).toMatchObject({ outcome: null, result: null });
  expect(chat(childId).delegationWaiting).toBe(true);
  expect(await messages()).toHaveLength(2);
});

it.each(['单项', '整组'])('父级停止%s委派时，已接收的独立来信继续处理，不把它当成委派结果', async (scope) => {
  const childId = await waitingChild();
  const working = observed('独立处理进行中');
  t.fake.enqueue(script().text('独立处理进行中').hang());
  t.app.services.assistant.deliverInternalMessage(childId, '独立唤醒', { kind: 'schedule', sourceId: 'daily' });
  await working;
  const delegationId = (await job('等待补充')).id;
  expect((await t.call(stopDelegationOp, scope === '单项' ? { id, delegationId } : { id })).status).toBe(204);
  expect(chat(childId).busy).toBe(true);
  expect(await job('等待补充')).toMatchObject({ outcome: Status.Aborted, result: null });
  expect((await t.call(abortAssistantOp, { id: childId })).status).toBe(200);
  await idle(id, 3);
  expect((await messages())?.some((m) => m.content.includes('独立处理进行中'))).toBe(false);
  expect(await job('等待补充')).toMatchObject({ outcome: Status.Aborted, result: null });
  const resumed = await restart();
  expect(resumed()).toHaveLength(0);
});

it.each(['同步异常', '明确拒绝'])('提交受托答复时%s，撤回父级输入后继续处理其余来信', async (mode) => {
  const childId = await waitingChild();
  const childSession = t.app.services.assistant.contextSource(childId).sessionId;
  const { id: otherId } = await queueOtherMessage(childId, '报错的补充版本');
  const submit = t.fake.promptAssistant.bind(t.fake);
  let failed = false;
  vi.spyOn(t.fake, 'promptAssistant').mockImplementation((input) => {
    if (input.sessionId === childSession && input.text.includes('报错的补充版本') && !failed) {
      failed = true;
      const error = new AppError(ErrorCode.OpencodeRequestFailed, 'Submission failed before acceptance', {
        responseReceived: true,
      });
      if (mode === '同步异常') throw error;
      const rejected = Promise.reject<never>(error);
      return { accepted: rejected, completed: rejected, started: Promise.resolve(), isRunning: async () => false };
    }
    return submit(input);
  });
  expect((await t.call(abortAssistantOp, { id })).status).toBe(200);
  await idle(id, 4);
  expect(await job('等待补充')).toMatchObject({
    outcome: Status.Failed,
    problem: 'Submission failed before acceptance',
  });
  expect((await t.call(abortAssistantOp, { id: otherId })).status).toBe(200);
  await idle(childId, 3);
  expect(t.fake.prompts.filter((p) => p.sessionId === childSession).map((p) => p.text)).toEqual([
    expect.stringContaining('等待补充'),
    expect.stringContaining('独立消息'),
  ]);
  expect((await messages())?.filter((m) => !m.outgoing)).toHaveLength(2);
  const resumed = await restart();
  expect(resumed()).toHaveLength(0);
});

it('父级在独立回合中补充后停止委派，只撤回补充且不会另启空轮', async () => {
  const childId = await waitingChild();
  await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 2 });
  const working = observed('独立处理进行中');
  t.fake.enqueue(script().text('独立处理进行中').hang());
  t.app.services.assistant.deliverInternalMessage(childId, '独立唤醒', { kind: 'schedule', sourceId: 'daily' });
  await working;
  t.fake.enqueue(script().callAppTool(Tool.SessionSend, { targetSessionId: childId, message: '不应投递的补充' }));
  await ask(id, '给它补充');
  await idle(id, 3);
  expect((await messages())?.at(-1)?.content).toBe('不应投递的补充');
  expect((await t.call(stopDelegationOp, { id })).status).toBe(204);
  await idle(id, 4);
  expect(chat(childId)).toMatchObject({ busy: true, usage: { turns: 2 } });
  expect((await t.call(abortAssistantOp, { id: childId })).status).toBe(200);
  expect(await job('等待补充')).toMatchObject({ outcome: Status.Aborted, result: null });
  const resumed = await restart();
  expect(resumed()).toHaveLength(0);
  expect(t.fake.prompts.some((p) => p.text.includes('不应投递的补充'))).toBe(false);
});

it('停止排队中的追问答复仍应唤醒同批的定时提醒', async () => {
  const childId = await waitingChild();
  await queueClarification(childId);
  t.app.services.assistant.deliverInternalMessage(childId, '独立提醒 960', { kind: 'wait', sourceId: 'elapsed' });
  expect((await t.call(stopDelegationOp, { id })).status).toBe(204);
  expect(await job('等待补充')).toMatchObject({ outcome: Status.Aborted });
  expect(chat(childId).queuePosition).not.toBeNull();
  await t.call(abortAssistantOp, { id });
  await idle(childId, 2);
  expect(t.fake.prompts.filter((p) => p.text.includes('独立提醒 960'))).toHaveLength(1);
  expect(t.fake.prompts.some((p) => p.text.includes('撤回的补充版本'))).toBe(false);
});

async function queueOtherMessage(childId: string, answer?: string) {
  await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 2 });
  const other = (await t.call(createConversationOp, {})).body;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const submit = t.fake.prompt.bind(t.fake);
  const paused = vi.spyOn(t.fake, 'prompt').mockImplementation(async (input) => {
    if (input.text.startsWith('第三方准备\n\n<turn_context>')) {
      entered.resolve();
      await release.promise;
    }
    return submit(input);
  });
  const pending = ask(other.id, '第三方准备');
  await entered.promise;
  const delivered = observed('第三方已发');
  try {
    await queueClarification(childId, answer);
    t.fake.enqueue(
      script()
        .callAppTool(Tool.SessionSend, { targetSessionId: childId, message: '独立消息' })
        .text('第三方已发')
        .hang(),
    );
  } finally {
    release.resolve();
  }
  await pending;
  await delivered;
  paused.mockRestore();
  return other;
}

it('停止排队中的追问答复只撤回父级来信，第三方的独立消息仍送达一次', async () => {
  const childId = await waitingChild();
  const other = await queueOtherMessage(childId);
  expect(await messages(childId)).toEqual(expect.arrayContaining([expect.objectContaining({ content: '独立消息' })]));
  expect((await t.call(stopDelegationOp, { id })).status).toBe(204);
  expect(await job('等待补充')).toMatchObject({ outcome: Status.Aborted });
  expect((await t.call(abortAssistantOp, { id: other.id })).status).toBe(200);
  await idle(childId, 2);
  expect(t.fake.prompts.filter((p) => p.text.includes('独立消息'))).toHaveLength(1);
  expect(t.fake.prompts.some((p) => p.text.includes('撤回的补充版本'))).toBe(false);
});

it.each(['项目会话', '先删中间会话', '先删上级会话'])('删除上级并重启后不能恢复已收窄的权限，%s', async (path) => {
  async function spawn(parent: string, goal: string, options: { projectId: string } | { role: Role }) {
    const initial = chat(parent).usage.turns;
    t.fake.enqueue(script().callAppTool(Tool.SessionSpawn, { goal, ...options }));
    t.fake.enqueue(script().text('已完成'));
    await ask(parent);
    await idle(parent, initial + 2);
    const item = await job(goal, parent);
    expect(item.outcome).toBe(Status.Completed);
    expect(chat(item.childId).permissionMode).toBe(PermissionMode.Full);
    return item.childId;
  }
  const remove = async (id: string) => expect((await t.call(deleteConversationOp, { id })).status).toBe(204);
  let middle: string | undefined;
  let child: string;
  if (path === '项目会话') {
    const projectId = chat(id).projectId;
    if (!projectId) throw new Error('Missing project');
    id = (await t.call(createConversationOp, { projectId, permissionMode: PermissionMode.Full })).body.id;
    child = await spawn(id, '调查已选项目', { projectId });
  } else {
    middle = await spawn(id, '第一项修改', { role: Role.Build });
    child = await spawn(middle, '第二项修改', { role: Role.Build });
    if (path === '先删中间会话') await remove(middle);
  }
  const narrow = (id: string) => t.call(setConversationPermissionModeOp, { id, permissionMode: PermissionMode.Ask });
  expect((await narrow(child)).status).toBe(200);
  expect((await narrow(id)).status).toBe(200);
  if (middle) {
    expect((await t.call(updateConversationOp, { id: child, agentId: Role.Readonly })).status).toBe(200);
    expect((await t.call(updateConversationOp, { id, agentId: Role.Plan })).status).toBe(200);
  }
  const escalate = () => t.call(setConversationPermissionModeOp, { id: child, permissionMode: PermissionMode.Full });
  expect((await escalate()).status).toBe(403);
  await remove(id);
  if (middle && path === '先删上级会话') await remove(middle);
  await restart();
  expect((await escalate()).status).toBe(403);
  expect(chat(child).permissionMode).toBe(PermissionMode.Ask);
  if (middle) expect((await t.call(updateConversationOp, { id: child, agentId: Role.Build })).status).toBe(403);
  t.fake.enqueue(script().text('沿用收窄后的权限'));
  await ask(child, '继续核对');
  await idle(child, 2);
  await remove(child);
  const db = new DatabaseSync(join(t.dataDir, DATABASE_FILE), { readOnly: true });
  try {
    expect(db.prepare('SELECT child_id FROM assistant_delegations').all()).toEqual([]);
  } finally {
    db.close();
  }
});

it.each(['role', 'mode'])('中间委派结束后，仍在运行的孙级写入需要先停止才能收窄上级范围（%s）', async (change) => {
  t.fake.enqueue(script().callAppTool(Tool.SessionSpawn, { goal: '首项修改', role: Role.Build }));
  t.fake.enqueue(script().text('初步完成'));
  await ask();
  await idle(id, 2);
  const middle = await job('首项修改');
  expect(middle.outcome).toBe(Status.Completed);
  const writing = observed('下级执行中');
  t.fake.enqueue(script().callAppTool(Tool.SessionSpawn, { goal: '后续修改', role: Role.Build }));
  t.fake.enqueue(script().text('下级执行中').hang());
  await ask(middle.childId, '继续上一次修改');
  await writing;
  const child = await job('后续修改', middle.childId);
  expect(chat(child.childId)).toMatchObject({
    busy: true,
    permissionMode: PermissionMode.Full,
    agent: { role: Role.Build },
  });
  const downgrade = () =>
    change === 'role'
      ? t.call(updateConversationOp, { id, agentId: Role.Plan })
      : t.call(setConversationPermissionModeOp, { id, permissionMode: PermissionMode.Ask });
  const result = await downgrade();
  expect(result.body).toMatchObject({ error: { code: ErrorCode.AssistantDelegationScope } });
  expect(chat(id)).toMatchObject({ agent: { role: Role.Build }, permissionMode: PermissionMode.Full });
  expect((await t.call(stopDelegationOp, { id })).status).toBe(204);
  expect(await job('后续修改', middle.childId)).toMatchObject({ outcome: Status.Aborted });
  expect((await downgrade()).status).toBe(200);
  expect(chat(id)).toMatchObject(
    change === 'role' ? { agent: { role: Role.Plan } } : { permissionMode: PermissionMode.Ask },
  );
});

it('父级收到委派回执并已调用业务，即使接受事件丢失，重启也不再发起新一轮', async () => {
  await writeFile(join(repo.path, 'marker.txt'), '已处理回执');
  const send = t.fake.promptAssistant.bind(t.fake);
  const working = observed('已暂存回执标记');
  const pendingAcceptance = new Promise<void>(() => {});
  const delayed = vi.spyOn(t.fake, 'promptAssistant').mockImplementation((input) => {
    const request = send(input);
    return input.text.includes('委派证据-8417')
      ? { ...request, accepted: pendingAcceptance, started: pendingAcceptance }
      : request;
  });
  t.fake.enqueue(script().callAppTool(Tool.SessionSpawn, { goal: '查资料' }));
  t.fake.enqueue(script().text('委派证据-8417'));
  t.fake.enqueue(
    script()
      .callDeferredTool('git_stage', { paths: ['marker.txt'] })
      .text('已暂存回执标记')
      .hang(),
  );
  await ask();
  await working;
  expect(await repo.git('show', ':marker.txt')).toBe('已处理回执');
  expect((await jobs()).map((item) => item.outcome)).toEqual([Status.Completed]);
  delayed.mockRestore();
  const resumed = await restart();
  if (chat(id).busy) await idle(id, 3);
  expect(resumed().some((p) => p.text.includes('委派证据-8417'))).toBe(false);
  expect(chat(id)).toMatchObject({ busy: false, usage: { turns: 2, latest: { status: Status.Interrupted } } });
  expect(await messages()).toHaveLength(2);
  expect(await repo.git('show', ':marker.txt')).toBe('已处理回执');
});

it.each(['自动回复', '主动发送', '仍在追问'])('升级时回合已完成但委派终态尚未写入 · %s', async (mode) => {
  t.fake.enqueue(script().callAppTool(Tool.SessionSpawn, { goal: '核实登记值' }));
  const work = script();
  const answer = '核实结果为 8071';
  const question = mode === '仍在追问';
  if (mode !== '自动回复')
    work.callAppTool(Tool.SessionSend, {
      targetSessionId: id,
      message: question ? '请补充版本' : answer,
      expectReply: question,
    });
  t.fake.enqueue(work.text(mode === '自动回复' ? answer : '已发送'));
  await ask();
  await idle(id, 2);
  const task = await job('核实登记值');
  const { dataDir, fake } = t;
  await t.close();
  // 还原旧版两个事务之间的副本。主动消息在子会话结束前已经独立送达，不应再次发送。
  const raw = new DatabaseSync(join(dataDir, DATABASE_FILE));
  try {
    raw
      .prepare('UPDATE assistant_delegations SET outcome = NULL, finished_at = NULL, result = NULL WHERE id = ?')
      .run(task.id);
    if (mode === '自动回复')
      raw
        .prepare('DELETE FROM assistant_session_messages WHERE from_conversation_id = ? AND to_conversation_id = ?')
        .run(task.childId, id);
  } finally {
    raw.close();
  }
  const sent = fake.prompts.length;
  t = await createTestApp({ dataDir, fake });
  if (chat(id).busy) await idle(id, 3);
  const recovered = await job('核实登记值');
  expect(recovered.outcome).toBe(question ? null : Status.Completed);
  expect(recovered.result).toBe(question ? null : answer);
  expect(await messages()).toHaveLength(2);
  expect(fake.prompts.slice(sent).map((p) => p.text)).toEqual(
    mode === '自动回复' ? [expect.stringContaining(answer)] : [],
  );
  const again = await restart();
  expect(again()).toHaveLength(0);
  expect(await messages()).toHaveLength(2);
});

it.each([false, true])(
  '旧版最后一轮是答复追问，不能把同毫秒的上一条追问当作本轮答复 · 已到上限 %s',
  async (limited) => {
    const childId = await waitingChild();
    t.fake.enqueue(script().callAppTool(Tool.SessionSend, { targetSessionId: childId, message: '当前版本' }));
    t.fake.enqueue(script().text('本轮结论 0148'));
    t.fake.enqueue(script().text('已收到新结论'));
    await ask(id, '答复追问');
    await idle(id, 4);
    const task = await job('等待补充');
    expect(task.result).toBe('本轮结论 0148');
    const { dataDir, fake } = t;
    await t.close();
    const raw = new DatabaseSync(join(dataDir, DATABASE_FILE));
    try {
      raw
        .prepare('UPDATE assistant_delegations SET outcome = NULL, finished_at = NULL, result = NULL WHERE id = ?')
        .run(task.id);
      raw
        .prepare(
          'DELETE FROM assistant_session_messages WHERE from_conversation_id = ? AND to_conversation_id = ? AND expect_reply = 0',
        )
        .run(childId, id);
      // 旧库只有毫秒时间。两轮时间重叠时，开发历史中的序号仍然能区分各自的消息。
      raw
        .prepare(
          'UPDATE assistant_session_messages SET created_at = (SELECT max(started_at) FROM assistant_turns WHERE conversation_id = ?) WHERE from_conversation_id = ? AND expect_reply = 1',
        )
        .run(childId, childId);
      if (limited)
        raw
          .prepare('UPDATE assistant_session_messages SET auto_hop = ? WHERE to_conversation_id = ?')
          .run(MAX_AUTO_PEER_TURNS, childId);
    } finally {
      raw.close();
    }
    const sent = fake.prompts.length;
    t = await createTestApp({ dataDir, fake });
    if (chat(id).busy) await idle(id, 5);
    const recovered = await job('等待补充');
    expect(recovered.outcome).toBe(Status.Completed);
    expect(recovered.result).toBe('本轮结论 0148');
    expect(recovered.problem).toEqual(limited ? expect.stringContaining('上限') : null);
    expect(await messages()).toHaveLength(limited ? 3 : 4);
    expect(fake.prompts.slice(sent).map((p) => p.text)).toEqual(
      limited ? [] : [expect.stringContaining('本轮结论 0148')],
    );
  },
);

it.each([false, true])('共享 Build 开始后再次写入或派发时，核对委派原分支，切换分支 %s', async (switched) => {
  const ready = observed('待执行写入');
  t.fake.enqueue(script().callAppTool(Tool.SessionSpawn, { goal: '共享改动', role: Role.Build }));
  t.fake.enqueue(
    script()
      .retry('待执行写入')
      .callDeferredTool('git_stage', { paths: ['marker.txt'] })
      .callAppTool(Tool.SessionSpawn, { goal: '继续修改', role: Role.Build }),
  );
  await ask();
  await ready;
  const { childId } = await job('共享改动');
  if (switched) await repo.git('switch', '-c', 'elsewhere');
  else await repo.git('commit', '--allow-empty', '-m', 'Advance the same branch');
  await writeFile(join(repo.path, 'marker.txt'), '进行中');
  const start = t.fake.toolCalls.length;
  t.fake.recoverModel();
  await idle(childId, 1);
  const expected = switched
    ? { isError: true, result: { code: ErrorCode.AssistantWorkspaceUnavailable } }
    : { isError: false };
  expect.soft(await repo.git('diff', '--cached', '--name-only')).toBe(switched ? '' : 'marker.txt');
  expect.soft(await repo.git('show', ':marker.txt')).toBe(switched ? '提交' : '进行中');
  expect(await readFile(join(repo.path, 'marker.txt'), 'utf8')).toBe('进行中');
  expect.soft(await jobs(childId)).toHaveLength(switched ? 0 : 1);
  expect((await t.call(listConfirmationsOp, { id: childId })).body.items).toEqual([]);
  expect(t.fake.toolCalls.slice(start, start + 2)).toMatchObject([expected, expected]);
  await idle(id, 2);
  if (!switched) {
    await idle(childId, 2);
    return;
  }
  // 委派结束后用户直接发起的新回合可以明确使用当前分支。
  t.fake.enqueue(script().callDeferredTool('git_stage', { paths: ['marker.txt'] }));
  await ask(childId, '在当前分支暂存 marker.txt');
  await idle(childId, 2);
  expect(await repo.git('show', ':marker.txt')).toBe('进行中');
});

it.each(['未到达', '只到一半', '包含多段', '没有文字'])(
  '自动回传以本轮完整答复为准，HTTP 结束时正文%s，迟到片段不重复交付',
  async (when) => {
    const goal = '核实退款编号';
    const prefix = '核实了本次退款场景的金额精度、舍入规则和原始订单，触发问题的退款核验号为 ';
    const text = prefix + 'REF-117';
    const suffix = '金额一致。';
    const parts = when === '没有文字' ? [] : [{ partId: 'prt_receipt', text }];
    if (when === '包含多段') parts.push({ partId: 'prt_conclusion', text: suffix });
    const answer = parts.map((p) => p.text).join('\n\n') || null;
    const received = answer ?? '调查完成，未返回文字。';
    const late: OpencodeEvent[] = [];
    const prompt = t.fake.promptAssistant.bind(t.fake);
    vi.spyOn(t.fake, 'promptAssistant').mockImplementation((input) => {
      if (!input.text.includes(goal) || late.length) return prompt(input);
      const { sessionId, messageId: parentMessageId } = input;
      const messageId = 'msg_receipt';
      const partId = 'prt_receipt';
      const piece = { sessionId, messageId, partId };
      const opening: OpencodeEvent[] = [
        { type: OpencodeEventType.Message, sessionId, messageId, parentMessageId, role: 'assistant' },
        { type: OpencodeEventType.Text, ...piece, kind: 'text', text: '', done: false },
        { type: OpencodeEventType.TextDelta, ...piece, delta: prefix },
      ];
      const promptResult = prompt(input);
      if (when === '未到达' || when === '没有文字') late.push(...opening);
      else t.fake.replay(opening);
      late.push(
        { type: OpencodeEventType.TextDelta, ...piece, delta: text.slice(prefix.length) },
        { type: OpencodeEventType.Text, ...piece, kind: 'text', text, done: true },
      );
      return {
        ...promptResult,
        completed: promptResult.completed.then((result) => ({
          ...result,
          reply: { messageId, parentMessageId, parts },
        })),
      };
    });
    t.fake.enqueue(script().callAppTool(Tool.SessionSpawn, { goal }));
    t.fake.enqueue(when === '没有文字' ? script().text('前序步骤的工作记录') : script().think('尚未交付的推理'));
    t.fake.enqueue(script().text('已接收回报'));
    await ask();
    await idle(id, 2);
    const child = await job(goal);
    const readTexts = () =>
      visibleAssistantMessages(t.app.services.assistant.transcript(child.childId, 0).entries)
        .filter((m) => m.role === 'Assistant')
        .map((m) => m.text);
    expect.soft(child).toMatchObject({ outcome: Status.Completed, result: answer });
    expect.soft((await messages())?.filter((m) => !m.outgoing).map((m) => m.content)).toEqual([received]);
    if (when === '没有文字') return;
    expect.soft(readTexts()).toEqual([answer]);
    const before = t.app.services.assistant.transcript(child.childId, 0);
    t.fake.replay(late);
    t.fake.replay(late);
    expect(t.app.services.assistant.transcript(child.childId, 0)).toEqual(before);
    expect(readTexts()).toEqual([answer]);
    expect((await messages())?.filter((m) => !m.outgoing).map((m) => m.content)).toEqual([received]);
    expect(chat(id).usage.turns).toBe(2);
  },
);

it('第十次来信来自独立会话时，停止原委派不继承这次往返次数', async () => {
  const childId = await waitingChild();
  const first = (await t.call(createConversationOp, {})).body.id;
  const second = (await t.call(createConversationOp, {})).body.id;
  for (let n = 1; n <= MAX_AUTO_PEER_TURNS; n++) {
    const targetSessionId = n === MAX_AUTO_PEER_TURNS ? childId : n % 2 ? second : first;
    t.fake.enqueue(script().callAppTool(Tool.SessionSend, { targetSessionId, message: `独立往返 ${n}` }));
  }
  const started = observed('独立往返已到达');
  t.fake.enqueue(script().text('独立往返已到达').hang());
  await ask(first);
  await started;
  const delegationId = (await job('等待补充')).id;
  expect((await t.call(stopDelegationOp, { id, delegationId })).status).toBe(204);
  expect(await job('等待补充')).toMatchObject({ outcome: Status.Aborted, result: null });
  expect(chat(childId).busy).toBe(true);
  expect((await messages())?.filter((m) => !m.outgoing)).toHaveLength(2);
  await t.call(abortAssistantOp, { id: childId });
  await idle(id, 3);
  expect(await messages()).toHaveLength(3);
});
