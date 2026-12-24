import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  AssistantPage,
  AssistantToolName,
  abortAssistantOp,
  applyDelegationOp,
  cancelAssistantCallOp,
  confirmAssistantCallOp,
  createConversationOp,
  delegationCallSchema,
  deleteConversationOp,
  ErrorCode,
  GitCheckoutKind,
  getDelegationChangesOp,
  getProjectOp,
  DevelopmentWorkspaceKind as Kind,
  listConfirmationsOp,
  listDelegationsOp,
  MCP_CALL_ARG,
  MCP_SESSION_ARG,
  openDevelopmentConversationOp,
  PermissionMode,
  DevelopmentRole as Role,
  ServerEventType,
  AssistantTurnStatus as Status,
  sendAssistantMessageOp,
  setConversationPermissionModeOp,
  updateConversationOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { callTool, connectMcp } from '../../../test/helpers/mcp.ts';
import { addProject } from '../../../test/helpers/tasks.ts';
import { DATABASE_FILE } from '../../core/db/database.ts';
import { listWorktrees } from '../git/index.ts';

let t: TestApp;
let source: Awaited<ReturnType<typeof addProject>>;
let target: Awaited<ReturnType<typeof addProject>>;
let id: string;
const jobs = async () => (await t.call(listDelegationsOp, { id })).body.items;
beforeEach(async () => {
  t = await createTestApp();
  source = await addProject(t, { files: { 'shared.txt': 'source' } });
  target = await addProject(t, { files: { 'shared.txt': 'target' } });
  id = (
    await t.call(openDevelopmentConversationOp, {
      projectId: source.project.id,
      kind: Kind.Direct,
      agentId: Role.Build,
      permissionMode: PermissionMode.Full,
    })
  ).body.id;
});
afterEach(async () => t.close());

async function openSender() {
  t.fake.enqueue(script().hang());
  const sent = await t.call(sendAssistantMessageOp, {
    id,
    text: '核对金额精度',
    context: { page: AssistantPage.Home, params: {} },
  });
  expect(sent.status).toBe(200);
  const sessionId = t.fake.prompts.at(-1)?.sessionId;
  if (!sessionId) throw new Error('Expected an active parent');
  const client = await connectMcp(t.assistantMcpUrl, t.app.assistantMcpToken);
  return {
    call: (tool: string, args: Record<string, unknown>) =>
      callTool(client, tool, { [MCP_SESSION_ARG]: sessionId, [MCP_CALL_ARG]: 'source-1', ...args }),
    close: () => client.close(),
  };
}

const reused = { isError: true, body: { code: ErrorCode.McpToolNotAllowed } };

it('session_spawn 同一调用只创建一次，重启后也不得换项目、角色、资料或入口', async () => {
  const args = {
    projectId: target.project.id,
    goal: '核对精度',
    expectedOutput: '字段',
    title: '旧项目',
    material: '订单',
  };
  const first = await openSender();
  const invoke = () => first.call(AssistantToolName.SessionSpawn, args);
  const [one, two] = await Promise.all([invoke(), invoke()]).finally(first.close);
  expect(one.body).toMatchObject({ status: Status.Running, projectId: target.project.id });
  expect(two).toEqual(one);
  expect(await jobs()).toHaveLength(1);
  const done = waitForEvent(
    t.app.events,
    ServerEventType.AssistantUpdated,
    (c) => c.id === id && c.usage.turns === 2 && !c.busy,
  );
  await t.call(abortAssistantOp, { id });
  await done;
  const { dataDir, fake } = t;
  await t.close();
  t = await createTestApp({ dataDir, fake });
  const resumed = await openSender();
  try {
    const replay = (change: Record<string, unknown>) =>
      resumed.call(AssistantToolName.SessionSpawn, { ...args, ...change });
    expect((await replay({ role: Role.Readonly })).body).toMatchObject({
      sessionId: one.body.sessionId,
      status: Status.Completed,
    });
    for (const change of [
      { projectId: source.project.id },
      { role: Role.Build },
      { goal: '修改精度' },
      { expectedOutput: '单元测试' },
      { title: '新项目' },
      { material: '合同' },
    ])
      expect(await replay(change)).toMatchObject(reused);
    expect(
      await resumed.call(AssistantToolName.DelegateWork, { goal: args.goal, expected: args.expectedOutput }),
    ).toMatchObject(reused);
    expect(await jobs()).toHaveLength(1);
    expect((await t.call(listConfirmationsOp, { id })).body.items).toHaveLength(0);
    const fresh = await replay({ [MCP_CALL_ARG]: 'source-2' });
    expect(fresh.body.status).toBe(Status.Running);
    expect(fresh.body.sessionId).not.toBe(one.body.sessionId);
    expect(await jobs()).toHaveLength(2);
  } finally {
    await resumed.close();
  }
});

it('升级前没有创建快照的只读委派仍可查原状态，不能改用其他角色', async () => {
  const sender = await openSender();
  try {
    const replay = (role: Role) => sender.call(AssistantToolName.SessionSpawn, { goal: '核对精度', role });
    const job = await replay(Role.Readonly);
    expect(job.body.status).toBe(Status.Running);
    const db = new DatabaseSync(join(t.dataDir, DATABASE_FILE));
    try {
      db.prepare('UPDATE assistant_delegations SET checkout=NULL WHERE id=?').run(String(job.body.delegationId));
    } finally {
      db.close();
    }
    expect(await replay(Role.Readonly)).toEqual(job);
    expect(await replay(Role.Plan)).toMatchObject(reused);
    expect(await jobs()).toHaveLength(1);
  } finally {
    await sender.close();
  }
});

function removeApprovalSource(cardId: string) {
  const db = new DatabaseSync(join(t.dataDir, DATABASE_FILE));
  try {
    db.prepare("UPDATE assistant_confirmations SET input=json_remove(input,'$.delegationSource') WHERE id=?").run(
      cardId,
    );
  } finally {
    db.close();
  }
}

it('delegate_work 旧确认卡只允许原请求查询待批和取消状态，不接受不同载荷', async () => {
  await t.call(setConversationPermissionModeOp, { id, permissionMode: PermissionMode.Ask });
  const sender = await openSender();
  try {
    const args = { goal: '核对精度', expected: '字段', role: Role.Build, isolated: true };
    const replay = (change: Record<string, unknown>) =>
      sender.call(AssistantToolName.DelegateWork, { ...args, ...change });
    const pending = await replay({});
    expect(pending.body.status).toBe('needs_confirmation');
    const card = String(pending.body.confirmation_id);
    removeApprovalSource(card);
    expect(await replay({})).toEqual(pending);
    expect(await replay({ isolated: false })).toMatchObject(reused);
    expect(await replay({ role: Role.Readonly })).toMatchObject(reused);
    await t.call(cancelAssistantCallOp, { id: card });
    expect((await replay({})).body.status).toBe('cancelled');
    expect(await replay({ material: '其他任务' })).toMatchObject(reused);
    expect((await t.call(listConfirmationsOp, { id })).body.items).toHaveLength(1);
    expect(await jobs()).toHaveLength(0);
    expect(await listWorktrees(source.repo.path)).toHaveLength(1);
  } finally {
    await sender.close();
  }
});

async function propose(projectId: string, isolated?: boolean) {
  t.fake.enqueue(
    script().callAppTool(AssistantToolName.SessionSpawn, {
      projectId,
      role: Role.Build,
      goal: '核实金额精度，已获批准',
      isolated,
    }),
  );
  const sent = await t.call(sendAssistantMessageOp, {
    id,
    text: '核实账务服务的金额精度',
    context: { page: AssistantPage.Home, params: {} },
  });
  expect(sent.status).toBe(200);
  await t.fake.settled();
  const [card] = (await t.call(listConfirmationsOp, { id })).body.items;
  if (!card) throw new Error('Missing approval');
  expect(await jobs()).toHaveLength(0);
  expect(t.fake.toolCalls.at(-1)?.result).toMatchObject({ status: 'needs_confirmation' });
  expect(JSON.stringify(t.fake.toolCalls.at(-1)?.result)).not.toContain('delegationSource');
  return card;
}

it.each(['branch', 'head', 'permissions', 'old'] as const)('跨项目审批不继承失效授权，变化项 %s', async (change) => {
  const { repo, project } = target;
  const card = await propose(project.id);
  expect(card.input).toMatchObject({
    targetProjectId: project.id,
    crossProject: true,
    isolated: true,
    allowWrite: true,
    delegationSource: {
      projectId: project.id,
      directory: repo.path,
      workspaceId: null,
      branch: 'main',
      head: await repo.git('rev-parse', 'HEAD'),
    },
  });
  if (change === 'branch') await repo.git('switch', '-c', 'other');
  if (change === 'head') await repo.git('commit', '--allow-empty', '-m', 'new target');
  if (change === 'permissions')
    expect((await t.call(updateConversationOp, { id, agentId: Role.Plan })).status).toBe(200);
  if (change === 'old') removeApprovalSource(card.id);
  const approved = await t.call(confirmAssistantCallOp, { id: card.id });
  expect(approved.body.result).toMatchObject({
    ok: false,
    error: {
      // 已切换为 Plan 时，确认入口先于委派处理器复核当前角色。
      code:
        change === 'permissions'
          ? ErrorCode.McpToolNotAllowed
          : change === 'old'
            ? ErrorCode.AssistantDelegationScope
            : ErrorCode.AssistantWorkspaceUnavailable,
    },
  });
  expect(await jobs()).toHaveLength(0);
  expect(await listWorktrees(repo.path)).toHaveLength(1);
});

it('跨项目合回需明确选择原目标，重启保留授权来源，不允许改写其他仓库或另一工作区', async () => {
  const { repo, project } = target;
  await writeFile(join(repo.path, 'dirty.txt'), 'uncommitted');
  const card = await propose(project.id);
  expect((await t.call(confirmAssistantCallOp, { id: card.id })).body.result?.ok).toBe(true);
  await t.fake.settled();
  const [job] = await jobs();
  if (!job) throw new Error('Missing delegation');
  expect(await readFile(join(job.directory, 'shared.txt'), 'utf8')).toBe('target');
  expect(existsSync(join(job.directory, 'dirty.txt'))).toBe(false);
  await writeFile(join(job.directory, 'deliver.txt'), 'change');
  const ref = { id, delegationId: job.id };
  const preview = await t.call(getDelegationChangesOp, ref);
  const { revision } = preview.body;
  if (!revision) throw new Error('Missing preview');
  expect(preview.body).toMatchObject({
    target: { projectId: project.id, workspaceId: null, branch: 'main', directory: repo.path },
    blocked: null,
  });
  const targetId = { projectId: project.id, workspaceId: null };
  for (const input of [
    ref,
    { ...ref, revision },
    { ...ref, target: targetId },
    { ...ref, revision, target: { projectId: source.project.id, workspaceId: null } },
    { ...ref, revision, target: { projectId: project.id, workspaceId: job.workspaceId ?? '' } },
  ]) {
    expect((await t.call(applyDelegationOp, input)).status).toBe(409);
  }
  for (const directory of [repo.path, source.repo.path]) expect(existsSync(join(directory, 'deliver.txt'))).toBe(false);
  const { dataDir } = t;
  await t.close();
  t = await createTestApp({ dataDir });
  const applied = await t.call(applyDelegationOp, { ...ref, target: targetId, revision });
  expect(applied.body.appliedFiles).toEqual(['deliver.txt']);
  expect(await readFile(join(repo.path, 'deliver.txt'), 'utf8')).toBe('change');
  expect(await readFile(join(repo.path, 'dirty.txt'), 'utf8')).toBe('uncommitted');
  expect(existsSync(join(source.repo.path, 'deliver.txt'))).toBe(false);
});

it('删除跨项目上级并重启，已清空的委派卡不妨碍子会话在原范围继续工作', async () => {
  const projectId = target.project.id;
  const card = await propose(projectId);
  expect((await t.call(confirmAssistantCallOp, { id: card.id })).body.result?.ok).toBe(true);
  await t.fake.settled();
  const [job] = await jobs();
  if (!job?.workspaceId) throw new Error('Missing isolated child');
  const child = job.childId;
  const branch = await target.repo.git('-C', job.directory, 'branch', '--show-current');
  expect(branch).not.toBe('main');
  for (const owner of [child, id]) {
    if (t.app.services.assistant.get(owner).busy)
      await waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === owner && !c.busy);
    expect(
      (await t.call(setConversationPermissionModeOp, { id: owner, permissionMode: PermissionMode.Ask })).status,
    ).toBe(200);
  }
  const message = { id: child, text: '继续核对本项目', context: { page: AssistantPage.Home, params: {} } };
  const inspect = async () => {
    const start = t.fake.toolCalls.length;
    t.fake.enqueue(
      script()
        .callAppTool('projects_list')
        .callDeferredTool('projects_get', { id: projectId })
        .callDeferredTool('projects_get', { id: source.project.id })
        .callDeferredTool('projects_update', { id: source.project.id, name: '不得改动' })
        .callDeferredTool('git_status', { id: projectId })
        .callDeferredTool('git_status', { id: projectId, checkout: { kind: GitCheckoutKind.Main } }),
    );
    expect((await t.call(sendAssistantMessageOp, message)).status).toBe(200);
    await t.fake.settled();
    const denied = { isError: true, result: { code: ErrorCode.AssistantDelegationScope } };
    expect(t.fake.toolCalls.slice(start)).toMatchObject([
      { isError: false, result: { items: [{ id: projectId }] } },
      { isError: false, result: { id: projectId } },
      denied,
      denied,
      { isError: false, result: { branch } },
      denied,
    ]);
    expect((await t.call(listConfirmationsOp, { id: child })).body.items).toEqual([]);
    expect((await t.call(getProjectOp, { id: source.project.id })).body.name).toBe(source.project.name);
  };
  await inspect();
  expect((await t.call(deleteConversationOp, { id })).status).toBe(204);
  const { dataDir, fake } = t;
  await t.close();
  t = await createTestApp({ dataDir, fake });
  expect(
    (await t.call(setConversationPermissionModeOp, { id: child, permissionMode: PermissionMode.Full })).status,
  ).toBe(403);
  await inspect();
  const db = new DatabaseSync(join(dataDir, DATABASE_FILE), { readOnly: true });
  try {
    expect(db.prepare('SELECT * FROM assistant_delegations WHERE child_id=?').get(child)).toMatchObject({
      parent_id: id,
      source_seq: null,
      target_project_id: null,
      checkout: null,
      goal: '',
      expected: '',
      directory: '',
      agent: '',
      result: null,
      problem: null,
    });
  } finally {
    db.close();
  }
  await t.app.services.assistant.development.release(job.workspaceId);
  expect((await t.call(sendAssistantMessageOp, message)).body).toMatchObject({
    error: { code: ErrorCode.AssistantWorkspaceUnavailable },
  });
});

it('明确批准直接写入的跨项目委派只使用目标主目录，不能再向父目录应用', async () => {
  const card = await propose(target.project.id, false);
  expect((await t.call(confirmAssistantCallOp, { id: card.id })).body.result?.ok).toBe(true);
  await t.fake.settled();
  const [job] = await jobs();
  if (!job) throw new Error('Missing direct delegation');
  expect(job).toMatchObject({
    directory: target.repo.path,
    isolated: false,
    direct: true,
    targetProjectId: target.project.id,
  });
  expect(job).not.toHaveProperty('checkout');
  expect(await listWorktrees(target.repo.path)).toHaveLength(1);
  const ref = { id, delegationId: job.id };
  expect((await t.call(getDelegationChangesOp, ref)).status).toBe(409);
  expect((await t.call(applyDelegationOp, ref)).status).toBe(409);
  expect(await readFile(join(source.repo.path, 'shared.txt'), 'utf8')).toBe('source');
  expect(await readFile(join(target.repo.path, 'shared.txt'), 'utf8')).toBe('target');
});

it.each([false, true])('显式写入另一主目录只授权该目标，取消不创建子会话，跨项目 %s', async (crossProject) => {
  if (!crossProject) {
    id = (await t.call(createConversationOp, { projectId: target.project.id })).body.id;
    await t.call(setConversationPermissionModeOp, { id, permissionMode: PermissionMode.Full });
  }
  const card = await propose(target.project.id, false);
  const request = delegationCallSchema.parse(card.input);
  expect(request).toMatchObject({
    isolated: false,
    delegationSource: { workspaceId: null, directory: target.repo.path },
  });
  expect((await t.call(confirmAssistantCallOp, { id: card.id, alwaysAllow: true })).status).toBe(400);
  await t.call(cancelAssistantCallOp, { id: card.id });
  expect(await jobs()).toHaveLength(0);
  expect(await listWorktrees(target.repo.path)).toHaveLength(1);
});
