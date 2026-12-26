import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AssistantPage,
  abortAssistantOp,
  closeAssistantTerminalOp,
  createAssistantTerminalOp,
  createConversationOp,
  deleteConversationOp,
  ErrorCode,
  getAssistantHistoryOp,
  getConversationOp,
  getModelSlotsOp,
  DevelopmentWorkspaceKind as Kind,
  listWorkspaceActivityOp,
  openDevelopmentConversationOp,
  PermissionMode,
  previewAssistantHistoryOp,
  DevelopmentRole as Role,
  releaseDevelopmentWorkspaceOp,
  ServerEventType,
  sendAssistantMessageOp,
  setConversationPermissionModeOp,
  trustDevelopmentProjectOp,
  undoAssistantTurnOp,
  updateSettingsOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';
import { listAssistantCommands } from './assistant.commands.ts';

let t: TestApp;
beforeEach(async () => {
  t = await createTestApp();
  await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 6 });
});
afterEach(() => t.close());
async function open(projectId: string, kind: Kind = Kind.Direct, agentId: Role = Role.Build) {
  const c = (await t.call(openDevelopmentConversationOp, { projectId, kind, agentId })).body;
  if (!c.workspace) throw new Error('No workspace');
  return { ...c, workspace: c.workspace };
}
const message = (id: string) => ({ id, text: '开始处理', context: { page: AssistantPage.Home, params: {} } });
const send = async (id: string) => (await t.call(sendAssistantMessageOp, message(id))).body;
const state = async (id: string) => (await t.call(getConversationOp, { id })).body;
const slots = async () => (await t.call(getModelSlotsOp, {})).body;
const textSeen = (id: string) =>
  waitForEvent(
    t.app.events,
    ServerEventType.AssistantTranscript,
    (d) => d.conversationId === id && d.entries.some((e) => e.kind === 'text'),
  );
const idle = (id: string) =>
  waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
async function hold(id: string) {
  const working = textSeen(id);
  t.fake.enqueue(script().text('正在写入').hang());
  await send(id);
  await working;
}
it('同一真实目录的不同登记按顺序写入，可取消或删除中间请求；只读、独立工作区与另一项目同时运行', async () => {
  const { project, repo } = await addProject(t);
  const active = await open(project.id);
  const next = await open(project.id);
  const cancelled = await open(project.id);
  const deleted = await open(project.id);
  const last = await open(project.id);
  const isolated = await open(project.id, Kind.Isolated);
  const other = await open((await addProject(t)).project.id);
  const reading = await open(project.id, Kind.Direct, Role.Readonly);
  expect(active.workspace.id).not.toBe(next.workspace.id);
  expect(active.workspace.directory).toBe(next.workspace.directory);
  await writeFile(join(repo.path, 'untracked.txt'), 'local');
  await hold(active.id);
  for (const c of [next, cancelled, deleted, last]) {
    expect(await send(c.id)).toMatchObject({ busy: true, writeOwnerId: active.id, queuePosition: null });
  }
  expect(await slots()).toMatchObject({ inUse: 1, queued: 0 });
  expect(t.fake.prompts).toHaveLength(1);
  await hold(reading.id);
  await hold(isolated.id);
  await hold(other.id);
  expect(await slots()).toMatchObject({ inUse: 4, queued: 0 });
  const current = (await t.call(listWorkspaceActivityOp, { projectId: project.id })).body.items;
  expect(current).toContainEqual(
    expect.objectContaining({ id: active.workspace.id, ownerId: active.id, changes: 1, terminals: 0 }),
  );
  expect(current).toContainEqual(
    expect.objectContaining({ id: isolated.workspace.id, ownerId: isolated.id, changes: 0 }),
  );
  expect(current.some((row) => row.id === other.workspace.id)).toBe(false);
  expect((await t.call(releaseDevelopmentWorkspaceOp, { id: isolated.workspace.id })).body).toMatchObject({
    error: { code: ErrorCode.AssistantWorkspaceBusy },
  });
  await t.call(abortAssistantOp, { id: cancelled.id });
  await t.call(deleteConversationOp, { id: deleted.id });
  expect((await state(cancelled.id)).writeOwnerId).toBeUndefined();
  const started = textSeen(next.id);
  t.fake.enqueue(script().text('轮到我了').hang());
  await t.call(abortAssistantOp, { id: active.id });
  await started;
  expect((await state(last.id)).writeOwnerId).toBe(next.id);
  const done = idle(last.id);
  t.fake.enqueue(script().text('结束'));
  await t.call(abortAssistantOp, { id: next.id });
  await done;
  expect(t.fake.prompts).toHaveLength(6);
  expect((await state(isolated.id)).busy).toBe(true);
  for (const c of [isolated, other, reading]) await t.call(abortAssistantOp, { id: c.id });
  expect((await slots()).inUse).toBe(0);
  await t.call(deleteConversationOp, { id: isolated.id });
  const { dataDir, fake } = t;
  await t.close();
  t = await createTestApp({ dataDir, fake });
  expect((await state(next.id)).workspace?.directory).toBe(active.workspace.directory);
  const restarted = (await t.call(listWorkspaceActivityOp, {})).body.items;
  expect(restarted.every((row) => !row.ownerId && row.terminals === 0)).toBe(true);
  expect(restarted.some((row) => row.id === isolated.workspace.id)).toBe(true);
  expect((await t.call(releaseDevelopmentWorkspaceOp, { id: isolated.workspace.id })).status).toBe(204);
  expect(existsSync(isolated.workspace.directory)).toBe(false);
  expect(existsSync(active.workspace.directory)).toBe(true);
});
it('写入命令等待期间取消不执行；真正获准后计入变更，其他会话写入时无法撤销', async () => {
  const { repo, project } = await addProject(t, { files: { '.opencode/commands/marker.md': 'check $ARGUMENTS' } });
  const first = await open(project.id);
  const second = await open(project.id);
  await t.call(trustDevelopmentProjectOp, { projectId: project.id, trusted: true });
  await hold(first.id);
  const name = 'done.txt';
  const path = join(repo.path, name);
  const command = {
    id: listAssistantCommands(repo.path).find((c) => c.name === 'marker')?.id ?? '',
    arguments: '!\x60echo hello > done.txt\x60',
    confirmedShell: true,
  };
  const apply = async () => (await t.call(sendAssistantMessageOp, { ...message(second.id), command })).body;
  expect((await apply()).writeOwnerId).toBe(first.id);
  await t.call(abortAssistantOp, { id: second.id });
  expect(existsSync(path)).toBe(false);
  expect((await apply()).writeOwnerId).toBe(first.id);
  const done = idle(second.id);
  t.fake.enqueue(script().text('已写入'));
  await t.call(abortAssistantOp, { id: first.id });
  await done;
  expect((await readFile(path, 'utf8')).trim()).toBe('hello');
  const history = (await t.call(getAssistantHistoryOp, { id: second.id })).body;
  const turn = history.turns.at(-1);
  if (!turn) throw new Error('No turn recorded');
  const input = { id: second.id, turnId: turn.turnId };
  const preview = (await t.call(previewAssistantHistoryOp, { ...input, redo: false })).body;
  await hold(first.id);
  const undo = () => t.call(undoAssistantTurnOp, { ...input, revision: preview.revision });
  expect((await undo()).body).toMatchObject({ error: { code: ErrorCode.AssistantWorkspaceBusy } });
  expect(existsSync(path)).toBe(true);
  await t.call(abortAssistantOp, { id: first.id });
  const restored = await undo();
  // 命令仅能识别整个目录的前后差异，不能把路径归给助手并自动删除。
  expect(preview.conflicts).toEqual([name]);
  expect(restored.body).toMatchObject({ error: { code: ErrorCode.AssistantHistoryConflict } });
  expect(existsSync(path)).toBe(true);
});
it('已确认的命令在独立分支提交后，原生请求收到同一工作区的新 HEAD', async () => {
  const file = '.opencode/commands/checkpoint.md';
  const template =
    '检查 !\x60git -c user.name=aw-test -c user.email=aw-test@example.com commit -q --allow-empty -m checkpoint && git rev-parse HEAD\x60';
  const { repo, project } = await addProject(t, { files: { [file]: template } });
  const original = await repo.git('rev-parse', 'HEAD');
  const { id, workspace } = await open(project.id, Kind.Isolated);
  await t.call(trustDevelopmentProjectOp, { projectId: project.id, trusted: true });
  const definition = listAssistantCommands(workspace.directory).find((c) => c.path === join(workspace.directory, file));
  if (!definition) throw new Error('Missing workspace command');
  const sent = await t.call(sendAssistantMessageOp, {
    ...message(id),
    command: { id: definition.id, arguments: '', confirmedShell: true },
  });
  expect(sent.status).toBe(200);
  await t.fake.settled();
  const current = await repo.git('-C', workspace.directory, 'rev-parse', 'HEAD');
  expect(current).not.toBe(original);
  expect(await repo.git('rev-parse', 'HEAD')).toBe(original);
  expect(await repo.git('-C', workspace.directory, 'branch', '--show-current')).toBe(workspace.branch);
  const prompt = t.fake.prompts.at(-1);
  expect(prompt?.directory).toBe(workspace.directory);
  expect(prompt?.command).toContain(current);
  expect(prompt?.system).toContain(`"head":"${current}"`);
});

it.each(['queue', 'snippet', 'definition'] as const)(
  '已确认的命令只有在原分支和原定义上才能继续执行 %s',
  async (change) => {
    const file = '.opencode/commands/marker.md';
    const { repo, project } = await addProject(t, { files: { [file]: 'check $ARGUMENTS' } });
    const active = await open(project.id);
    const next = await open(project.id);
    await t.call(trustDevelopmentProjectOp, { projectId: project.id, trusted: true });
    await hold(active.id);
    const command = {
      id: listAssistantCommands(repo.path).find((c) => c.name === 'marker')?.id ?? '',
      arguments: `${change === 'snippet' ? '!\x60git switch -c moved\x60 ' : ''}!\x60echo written > receipt.txt\x60`,
      confirmedShell: true,
    };
    const scripts = t.fake.prompts.length;
    const submitted = await t.call(sendAssistantMessageOp, { ...message(next.id), command });
    expect(submitted.body.writeOwnerId).toBe(active.id);
    if (change === 'queue') await repo.git('switch', '-c', 'moved');
    if (change === 'definition') await writeFile(join(repo.path, file), 'replaced $ARGUMENTS');
    const done = idle(next.id);
    await t.call(abortAssistantOp, { id: active.id });
    await done;
    expect.soft(existsSync(join(repo.path, 'receipt.txt'))).toBe(false);
    expect(await repo.git('branch', '--show-current')).toBe(change === 'definition' ? 'main' : 'moved');
    expect(t.fake.prompts).toHaveLength(scripts);
    expect((await state(next.id)).writeOwnerId).toBeUndefined();
    expect(t.app.services.assistant.history(next.id).entries.at(-1)).toMatchObject({
      kind: 'error',
      data: {
        code: change === 'definition' ? ErrorCode.AssistantCommandChanged : ErrorCode.AssistantWorkspaceUnavailable,
      },
    });
  },
);

it.each(['权限收回', '替换目录', '正常写入'])('等待模型的个人命令绑定本次授权和产物目录，%s', async (change) => {
  const config = join(t.dataDir, 'commands.json');
  await writeFile(config, JSON.stringify({ command: { receipt: { template: '检查 $ARGUMENTS' } } }));
  vi.stubEnv('OPENCODE_CONFIG', config);
  try {
    await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1 });
    const active = (await t.call(createConversationOp, {})).body;
    const next = (await t.call(createConversationOp, { permissionMode: PermissionMode.Full })).body;
    const directory = t.app.services.assistant.filesDir(next.id);
    await mkdir(directory, { recursive: true });
    await hold(active.id);
    const command = {
      id: listAssistantCommands().find((c) => c.path === config)?.id ?? '',
      arguments: '!\x60echo written > receipt.txt\x60',
    };
    const submitted = await t.call(sendAssistantMessageOp, { ...message(next.id), command });
    expect(submitted.body.queuePosition).toBe(1);
    if (change === '替换目录') {
      await rename(directory, `${directory}-old`);
      await mkdir(directory);
    } else if (change === '权限收回') {
      const updated = await t.call(setConversationPermissionModeOp, {
        id: next.id,
        permissionMode: PermissionMode.Ask,
      });
      expect(updated.body.permissionMode).toBe(PermissionMode.Ask);
    }
    const done = idle(next.id);
    t.fake.enqueue(script().text('收到'));
    await t.call(abortAssistantOp, { id: active.id });
    await done;
    const receipt = join(directory, 'receipt.txt');
    if (change === '正常写入') {
      expect((await readFile(receipt, 'utf8')).trim()).toBe('written');
      expect(t.fake.prompts.at(-1)?.directory).toBe(directory);
    } else {
      expect.soft(existsSync(receipt)).toBe(false);
      expect(existsSync(join(`${directory}-old`, 'receipt.txt'))).toBe(false);
      expect(t.fake.prompts).toHaveLength(1);
      expect(t.app.services.assistant.history(next.id).entries.at(-1)).toMatchObject({
        kind: 'error',
        data: {
          code: change === '权限收回' ? ErrorCode.AssistantCommandDenied : ErrorCode.AssistantWorkspaceUnavailable,
        },
      });
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

it('运行时失联后释放占用与等待，不会自动派发排队的消息', async () => {
  const { project } = await addProject(t);
  const first = await open(project.id);
  const second = await open(project.id);
  await hold(first.id);
  await send(second.id);
  const stopped = idle(second.id);
  t.fake.crash();
  await stopped;
  expect((await state(first.id)).busy).toBe(false);
  expect((await state(second.id)).writeOwnerId).toBeUndefined();
  expect((await slots()).inUse).toBe(0);
  expect(t.fake.prompts).toHaveLength(1);
});

it('两个会话使用同一个独立工作区时，终端归属按会话显示，关掉终端才能释放', async () => {
  const { project } = await addProject(t);
  const one = await open(project.id, Kind.Isolated);
  const other = (
    await t.call(openDevelopmentConversationOp, {
      projectId: project.id,
      kind: Kind.Isolated,
      workspaceId: one.workspace.id,
    })
  ).body;
  const terminal = await t.call(createAssistantTerminalOp, { id: other.id });
  expect(terminal.status).toBe(201);
  const activity = async () => (await t.call(listWorkspaceActivityOp, {})).body.items;
  expect(await activity()).toMatchObject([{ id: one.workspace.id, terminals: 1, terminalOwners: [other.id] }]);
  expect((await t.call(releaseDevelopmentWorkspaceOp, { id: one.workspace.id })).body).toMatchObject({
    error: { code: ErrorCode.AssistantWorkspaceBusy },
  });
  await t.call(closeAssistantTerminalOp, { id: other.id, terminalId: terminal.body.id });
  expect(await activity()).toMatchObject([{ terminals: 0, terminalOwners: [] }]);
  expect((await t.call(releaseDevelopmentWorkspaceOp, { id: one.workspace.id })).status).toBe(204);
});

it.each(['切回原分支', '未变化', '修改远端', '同分支新提交', '旧版请求'])(
  '本轮交付以用户确认的实际检出为准，等待期间%s',
  async (change) => {
    await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1 });
    const { project, repo } = await addProject(t);
    const remote = join(t.dataDir, 'origin.git');
    const other = join(t.dataDir, 'next.git');
    await repo.git('init', '--bare', remote);
    await repo.git('init', '--bare', other);
    await repo.git('remote', 'add', 'origin', remote);
    const current = await open(project.id);
    const active = (await t.call(createConversationOp, {})).body;
    await hold(active.id);
    if (change !== '修改远端') await repo.git('switch', '-c', 'reviewed');
    const commit = await repo.git('rev-parse', 'HEAD');
    const deliverySource = {
      workspaceId: current.workspace.id,
      branch: await repo.git('branch', '--show-current'),
      commit,
    };
    const request = {
      ...message(current.id),
      delivery: { mode: 'push' as const },
      ...(change === '旧版请求' ? {} : { deliverySource }),
    };
    const submitted = await t.call(sendAssistantMessageOp, request);
    expect(submitted.body.queuePosition).toBe(1);
    if (change === '切回原分支' || change === '旧版请求') await repo.git('switch', 'main');
    if (change === '修改远端') await repo.git('remote', 'set-url', 'origin', other);
    if (change === '同分支新提交') await repo.git('commit', '--allow-empty', '-m', 'next');
    const branch = await repo.git('branch', '--show-current');
    const done = idle(current.id);
    t.fake.enqueue(script().callDeferredTool('git_push', { id: project.id, branch }));
    await t.call(abortAssistantOp, { id: active.id });
    const result = await done;
    const refs = (path: string) =>
      repo.git('--git-dir', path, 'for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads');
    expect.soft(await refs(remote)).toBe(change === '未变化' ? `reviewed ${commit}` : '');
    expect.soft(await refs(other)).toBe('');
    expect(result.writeOwnerId).toBeUndefined();
    expect((await slots()).inUse).toBe(0);
    if (change === '未变化') expect(result.pendingConfirmationIds).toEqual([]);
    else if (change === '修改远端') {
      expect(t.fake.toolCalls.at(-1)?.result).toMatchObject({ code: ErrorCode.AssistantWorkspaceUnavailable });
    } else {
      expect(t.fake.prompts).toHaveLength(1);
      expect(t.app.services.assistant.history(current.id).entries.at(-1)).toMatchObject({
        kind: 'error',
        data: { code: ErrorCode.AssistantWorkspaceUnavailable },
      });
    }
  },
);

it('确认实施前已切回创建时的分支，拒绝过期的页面选择', async () => {
  const { project, repo } = await addProject(t);
  const current = await open(project.id);
  const commit = await repo.git('rev-parse', 'HEAD');
  await repo.git('branch', 'reviewed');
  const request = {
    ...message(current.id),
    delivery: { mode: 'push' as const },
    deliverySource: { workspaceId: current.workspace.id, branch: 'reviewed', commit },
  };
  const rejected = await t.call(sendAssistantMessageOp, request);
  expect(rejected.body).toMatchObject({ error: { code: ErrorCode.AssistantWorkspaceUnavailable } });
  expect(t.fake.prompts).toHaveLength(0);
  expect((await slots()).inUse).toBe(0);
});

it('等待期间合并目标推进，本轮不能自动交付到另一提交', async () => {
  await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1 });
  const { project, repo } = await addProject(t);
  await repo.git('branch', 'release');
  await repo.git('commit', '--allow-empty', '-m', 'working');
  const current = await open(project.id);
  const active = (await t.call(createConversationOp, {})).body;
  const commit = await repo.git('rev-parse', 'HEAD');
  await hold(active.id);
  const submitted = await t.call(sendAssistantMessageOp, {
    ...message(current.id),
    delivery: { mode: 'merge', target: 'release' },
    deliverySource: { workspaceId: current.workspace.id, branch: 'main', commit },
  });
  expect(submitted.body.queuePosition).toBe(1);
  const advanced = await repo.git('commit-tree', 'release^{tree}', '-p', 'release', '-m', 'advanced');
  await repo.git('update-ref', 'refs/heads/release', advanced);
  t.fake.enqueue(
    script().callDeferredTool('git_merge', {
      source: 'main',
      target: 'release',
      strategy: 'merge',
      message: 'merge release',
    }),
  );
  const done = idle(current.id);
  await t.call(abortAssistantOp, { id: active.id });
  await done;
  expect(t.fake.toolCalls.at(-1)?.result).toMatchObject({ code: ErrorCode.AssistantWorkspaceUnavailable });
  expect(await repo.git('rev-parse', 'release')).toBe(advanced);
  expect(await repo.git('rev-parse', 'HEAD')).toBe(commit);
  expect(await repo.git('branch', '--show-current')).toBe('main');
  expect(await repo.git('status', '--porcelain')).toBe('');
});

it('交付准备时停止，返回时已可再发，原请求从未进入模型', async () => {
  const { project } = await addProject(t);
  const { id } = await open(project.id);
  const assistant = t.app.services.assistant;
  const pending = assistant.send({ ...message(id), delivery: { mode: 'commit' } });
  const [stopped] = await Promise.all([
    assistant.abort(id),
    expect(pending).rejects.toMatchObject({ code: ErrorCode.AssistantBusy }),
  ]);
  expect(stopped.busy).toBe(false);
  expect(t.fake.prompts).toHaveLength(0);
  expect((await slots()).inUse).toBe(0);
  t.fake.enqueue(script().text('已收到下一条'));
  const done = idle(id);
  await send(id);
  await done;
  expect(t.fake.prompts).toHaveLength(1);
});

it('交付准备后上一条写入仍在收尾，界面收到失败后的空闲状态', async () => {
  const { project } = await addProject(t);
  const { id, workspace } = await open(project.id);
  // 用户已停止上一轮，但最后一个 Git 进程还持有写入权。
  const development = t.app.services.assistant.development;
  development.writes.claim(id, workspace.directory);
  const release = development.acquireWrite(workspace.directory, id);
  development.writes.release(id);
  const busy: boolean[] = [];
  const unsubscribe = t.app.events.subscribe((event) => {
    if (event.type === ServerEventType.AssistantUpdated && event.data.id === id) busy.push(event.data.busy);
  });
  try {
    const request = await t.call(sendAssistantMessageOp, { ...message(id), delivery: { mode: 'commit' } });
    expect(request.body).toMatchObject({ error: { code: ErrorCode.AssistantWorkspaceBusy } });
    expect(busy[0]).toBe(true);
    expect(busy.at(-1)).toBe(false);
    expect(t.fake.prompts).toHaveLength(0);
    expect(await slots()).toMatchObject({ inUse: 0, queued: 0 });
  } finally {
    unsubscribe();
    release();
  }
});

it.each(['模型排队后提交变化', '等待同目录时取消'])('交付%s，独立提醒和回执仍投递一次', async (scenario) => {
  const { project, repo } = await addProject(t);
  const remote = join(t.dataDir, 'origin.git');
  await repo.git('init', '--bare', remote);
  await repo.git('remote', 'add', 'origin', remote);
  const { id, workspace } = await open(project.id);
  const cancel = scenario === '等待同目录时取消';
  await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1 });
  const active = cancel ? await open(project.id) : (await t.call(createConversationOp, {})).body;
  await hold(active.id);
  const queued = await t.call(sendAssistantMessageOp, {
    ...message(id),
    text: '根据原方案提交并推送本轮修改',
    delivery: { mode: 'push' },
    deliverySource: {
      workspaceId: workspace.id,
      branch: workspace.branch,
      commit: await repo.git('rev-parse', 'HEAD'),
    },
  });
  expect(queued.body).toMatchObject(cancel ? { writeOwnerId: active.id } : { queuePosition: 1 });
  const assistant = t.app.services.assistant;
  assistant.deliverInternalMessage(id, '检查报表进度', { kind: 'schedule', sourceId: 'daily' });
  await assistant.deliver(id, '关联任务已结束');
  if (cancel) {
    await t.call(abortAssistantOp, { id });
    expect(await state(id)).toMatchObject({ busy: true, writeOwnerId: active.id });
  } else {
    await repo.git('commit', '--allow-empty', '-m', 'advanced');
  }
  const done = waitForEvent(
    t.app.events,
    ServerEventType.AssistantUpdated,
    (c) => c.id === id && !c.busy && c.usage.latest?.source === 'app',
  );
  // 新一轮即使申请推送同一分支，也必须另行确认。
  t.fake.enqueue(script().callDeferredTool('git_push', { branch: workspace.branch }).text('已处理独立提醒'));
  await t.call(abortAssistantOp, { id: active.id });
  await done;
  await t.fake.settled();
  expect(t.fake.prompts).toHaveLength(2);
  const notification = t.fake.prompts.at(-1);
  expect(notification?.text).toContain('检查报表进度');
  expect(notification?.text).toContain('关联任务已结束');
  expect(notification?.text).not.toContain('根据原方案提交并推送本轮修改');
  expect(notification?.text).toContain('Source: app');
  expect(notification?.text).not.toContain('Commit only');
  const current = await state(id);
  expect(current.writeOwnerId).toBeUndefined();
  expect(current.pendingConfirmationIds).toHaveLength(1);
  expect(await repo.git('--git-dir', remote, 'for-each-ref', 'refs/heads')).toBe('');
  expect(await slots()).toMatchObject({ inUse: 0, queued: 0 });
  const next = idle(id);
  await send(id);
  await next;
  expect(t.fake.prompts.at(-1)?.text.split('\n\n<turn_context>')[0]).toBe(message(id).text);
  expect(t.fake.prompts.at(-1)?.text).not.toContain('检查报表进度');
});

it('交付来源失效时接到的独立通知只处理一次，不携带交付授权', async () => {
  const { project, repo } = await addProject(t);
  const { id, workspace } = await open(project.id);
  const commit = await repo.git('rev-parse', 'HEAD');
  t.fake.enqueue(script().text('已处理通知'));
  const done = waitForEvent(
    t.app.events,
    ServerEventType.AssistantUpdated,
    (c) => c.id === id && !c.busy && c.usage.latest?.source === 'app',
  );
  const assistant = t.app.services.assistant;
  const pending = assistant.send({
    ...message(id),
    delivery: { mode: 'commit' },
    deliverySource: { workspaceId: workspace.id, branch: 'stale', commit },
  });
  await Promise.all([
    assistant.deliver(id, '来自应用的独立通知'),
    expect(pending).rejects.toMatchObject({ code: ErrorCode.AssistantWorkspaceUnavailable }),
  ]);
  await done;
  await t.fake.settled();
  expect(t.fake.prompts).toHaveLength(1);
  expect(t.fake.prompts[0]?.text).toContain('来自应用的独立通知');
  expect(t.fake.prompts[0]?.text).toContain('Source: app');
  expect(t.fake.prompts[0]?.text).not.toContain('Commit only');
  expect((await state(id)).busy).toBe(false);
});
