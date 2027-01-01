import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  AppError,
  ASSISTANT_RECOVERY_ENTRIES,
  ATTACHMENT_NAME_HEADER,
  abortAssistantOp,
  changeWorkspaceMcpOp,
  confirmAssistantCallOp,
  createAssistantContinuationOp,
  createConversationOp,
  createSkillOp,
  DevelopmentRole,
  DevelopmentWorkspaceKind,
  deleteConversationOp,
  ErrorCode,
  forkAssistantMessageOp,
  getAssistantHistoryOp,
  listAssistantAttachmentsOp,
  listConfirmationsOp,
  listDevelopmentWorkspacesOp,
  McpToolName,
  openDevelopmentConversationOp,
  PermissionMode,
  previewAssistantHistoryOp,
  redoAssistantTurnOp,
  ServerEventType,
  sendAssistantMessageOp,
  TranscriptEntryKind,
  trustDevelopmentProjectOp,
  undoAssistantTurnOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { workspaceService } from '../../../test/fakes/workspace-mcp.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';
import { DATABASE_FILE } from '../../core/db/database.ts';
import * as git from '../git/index.ts';
import { listAssistantCommands } from './assistant.commands.ts';

let t: TestApp;
beforeEach(async () => {
  t = await createTestApp();
});
afterEach(async () => {
  await t.close();
});
async function restart() {
  const { dataDir, fake } = t;
  await t.close();
  t = await createTestApp({ dataDir, fake });
}
const message = (id: string, text: string, attachmentIds: string[] = []) => ({
  id,
  text,
  attachmentIds,
  context: { page: 'home' as const, params: {} },
});
async function send(id: string, text: string, attachmentIds?: string[]) {
  const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
  expect((await t.call(sendAssistantMessageOp, message(id, text, attachmentIds))).status).toBe(200);
  return idle;
}

const upload = async (name: string) =>
  (
    await t.request({
      method: 'POST',
      url: '/attachments',
      headers: { 'content-type': 'application/octet-stream', [ATTACHMENT_NAME_HEADER]: name },
      payload: name,
    })
  ).json().id;

it('从通用助手的指定回复分支，删除来源与重启后仍只保留选定范围的消息和附件', async () => {
  const { id } = (await t.call(createConversationOp, {})).body;
  const first = await upload('first.txt');
  t.fake.enqueue(script().text('切分点的完整回复'));
  await send(id, '保留的问句', [first]);
  const point = t.app.services.assistant.transcript(id, 0).entries.findLast((e) => e.kind === 'text');
  if (!point) throw new Error('Missing assistant answer');
  await send(id, '隐藏的问句', [await upload('later.txt')]);
  const child = await t.call(forkAssistantMessageOp, { id, seq: point.seq });
  expect(child.status, JSON.stringify(child.body)).toBe(201);
  const branch = child.body.id;
  expect((await t.call(getAssistantHistoryOp, { id: branch })).body.parent).toEqual({
    parentId: id,
    cutoffSeq: point.seq,
    available: true,
  });
  await t.call(deleteConversationOp, { id });
  await restart();
  expect((await t.call(getAssistantHistoryOp, { id: branch })).body.parent?.available).toBe(false);
  expect((await t.call(listAssistantAttachmentsOp, { id: branch })).body.items.map((f) => f.id)).toEqual([first]);
  await send(branch, '继续');
  const text = t.fake.prompts.at(-1)?.text;
  expect(text).toContain('切分点的完整回复');
  expect(text).toContain('保留的问句');
  expect(text).toContain('first.txt');
  expect(text).not.toMatch(/later.txt|隐藏的问句/);
});

it('开发工作区只在会话确实缺失时提示恢复，从历史分支重新询问授权', async () => {
  const { project } = await addProject(t);
  await t.call(trustDevelopmentProjectOp, { projectId: project.id, trusted: true });
  const { body: source } = await t.call(openDevelopmentConversationOp, {
    projectId: project.id,
    agentId: DevelopmentRole.Build,
    kind: DevelopmentWorkspaceKind.Direct,
    permissionMode: PermissionMode.Full,
  });
  const { id } = source;
  expect(source.permissionMode).toBe(PermissionMode.Full);
  const long = script().text('已确认开发需求');
  for (let i = 0; i < ASSISTANT_RECOVERY_ENTRIES; i++) long.think('后续检查');
  t.fake.enqueue(long);
  await send(id, '保留已有需求', [await upload('scope.txt')]);
  const assistant = t.app.services.assistant;
  const original = assistant.contextSource(id);
  const anchor = assistant.transcript(id, 0).entries.findLast((e) => e.kind === TranscriptEntryKind.Text);
  if (!anchor) throw new Error('Missing assistant answer');
  const error = (sessionMissing: boolean) =>
    new AppError(ErrorCode.OpencodeRequestFailed, 'session error', { operation: 'session.get', sessionMissing });
  vi.spyOn(t.fake, 'sessionRules').mockRejectedValueOnce(error(false)).mockRejectedValueOnce(error(true));
  const input = message(id, '未发出的变更');
  expect((await t.call(sendAssistantMessageOp, input)).status).toBe(502);
  const missing = await t.call(sendAssistantMessageOp, input);
  expect(missing.status).toBe(409);
  expect(missing.raw.json()).toMatchObject({
    error: { code: ErrorCode.AssistantSessionMissing, details: { id, seq: anchor.seq } },
  });
  const native = vi.spyOn(t.fake, 'sessionMessages').mockRejectedValueOnce(error(true));
  const result = await t.call(forkAssistantMessageOp, { id, seq: anchor.seq, fromHistory: true });
  expect(result.status, JSON.stringify(result.body)).toBe(201);
  expect(native).not.toHaveBeenCalled();
  native.mockRestore();
  expect(result.body).toMatchObject({
    permissionMode: PermissionMode.Ask,
    agent: { role: DevelopmentRole.Build },
    workspace: { directory: source.workspace?.directory },
  });
  await send(result.body.id, '新服务继续');
  const text = t.fake.prompts.at(-1)?.text;
  expect(text).toContain('保留已有需求');
  expect(text).toContain('已确认开发需求');
  expect(text).toContain('scope.txt');
  expect(text).not.toContain('未发出的变更');
  expect(assistant.contextSource(id)).toEqual(original);
  expect(assistant.contextSource(result.body.id).sessionId).not.toBe(original.sessionId);
});

it.each(['切换分支', '同分支前进', '检查 Git 时撤权'])(
  '外部 MCP 发送复核期间%s，保留未发消息与附件供重试',
  async (change) => {
    const { project, repo } = await addProject(t);
    const { id } = (
      await t.call(openDevelopmentConversationOp, {
        projectId: project.id,
        agentId: DevelopmentRole.Build,
        kind: DevelopmentWorkspaceKind.Direct,
      })
    ).body;
    workspaceService(t.fake, 'atlas', 'read');
    expect((await t.call(changeWorkspaceMcpOp, { id, name: 'atlas', action: 'enable' })).status).toBe(200);
    const attachment = await upload('draft.txt');
    const text = '在当前版本核对这份资料';
    const create = t.fake.createSession.bind(t.fake);
    const status = t.fake.mcpStatus.bind(t.fake);
    vi.spyOn(t.fake, 'createSession').mockImplementationOnce(async (input) => {
      const session = await create(input);
      vi.spyOn(t.fake, 'mcpStatus').mockImplementationOnce(async (directory) => {
        if (change === '切换分支') await repo.git('switch', '-c', 'another');
        else if (change === '同分支前进') await repo.git('commit', '--allow-empty', '-m', 'updated base');
        else {
          // 读取真实 Git 状态期间通过正常接口撤销许可，不能让刚从原生端取回的旧许可通过。
          const read = git.readStatus;
          const pending = vi.spyOn(git, 'readStatus').mockImplementationOnce(async (...args) => {
            pending.mockRestore();
            const [result, disabled] = await Promise.all([
              read(...args),
              t.call(changeWorkspaceMcpOp, { id, name: 'atlas', action: 'disable' }),
            ]);
            expect(disabled.status).toBe(200);
            return result;
          });
        }
        return status(directory);
      });
      return session;
    });
    const response = await t.call(sendAssistantMessageOp, message(id, text, [attachment]));
    const code =
      change === '检查 Git 时撤权'
        ? ErrorCode.AssistantWorkspaceToolUnavailable
        : ErrorCode.AssistantWorkspaceUnavailable;
    expect.soft(response.body).toMatchObject({ error: { code } });
    expect.soft(t.fake.prompts).toHaveLength(0);
    const entries = () =>
      t.app.services.assistant.transcript(id, 0).entries.filter((e) => e.kind === TranscriptEntryKind.UserMessage);
    expect.soft(entries()).toEqual([]);
    expect.soft((await t.call(listAssistantAttachmentsOp, { id })).body.items).toEqual([]);
    if (change === '切换分支') await repo.git('switch', 'main');
    await send(id, text, [attachment]);
    expect(entries()).toHaveLength(1);
    expect(t.fake.prompts).toHaveLength(1);
    expect(t.fake.prompts[0]?.text).toContain('draft.txt');
  },
);

function changeTwoFiles(id: string) {
  const paths = ['one.txt', 'two.txt'];
  const prompt = t.fake.prompt.bind(t.fake);
  vi.spyOn(t.fake, 'prompt').mockImplementationOnce(async (input) => {
    const { sessionId, directory } = input;
    const event = { sessionId, directory, callId: 'patch_1', paths };
    const { developmentHistory } = t.app.services.assistant;
    await developmentHistory.edit(id, { ...event, phase: 'before' });
    for (const path of paths) await writeFile(join(directory, path), 'new');
    await developmentHistory.edit(id, { ...event, phase: 'after' });
    return prompt(input);
  });
  return paths;
}

async function editedWorkspace() {
  const file = '.opencode/commands/review.md';
  const { project, repo } = await addProject(t, {
    files: { 'one.txt': '1', 'two.txt': '2', [file]: 'check $ARGUMENTS' },
  });
  await t.call(trustDevelopmentProjectOp, { projectId: project.id, trusted: true });
  const open = async () =>
    (
      await t.call(openDevelopmentConversationOp, {
        projectId: project.id,
        agentId: DevelopmentRole.Build,
        kind: DevelopmentWorkspaceKind.Direct,
      })
    ).body;
  const { id } = await open();
  await send(id, '保留的首轮');
  changeTwoFiles(id);
  await send(id, '改两处');
  const state = async () => (await t.call(getAssistantHistoryOp, { id })).body;
  const turn = (await state()).turns.at(-1);
  const path = join(repo.path, file);
  const definition = listAssistantCommands(repo.path).find((item) => item.path === path);
  if (!turn?.changed || !definition) throw new Error('Missing edit or command');
  const input = { id, turnId: turn.turnId };
  const preview = (redo: boolean) => t.call(previewAssistantHistoryOp, { ...input, redo });
  const command = { id: definition.id, arguments: '', confirmedShell: true };
  const entries = () => t.app.services.assistant.transcript(id, 0).entries;
  return { id, repo, open, path, input, command, entries, state, preview };
}

it('恢复原生会话期间命令失效，未发送的输入和附件不进入历史，仍能恢复上一轮', async () => {
  const { id, repo, path, input, command, entries, state, preview } = await editedWorkspace();
  const revision = (await preview(false)).body.revision;
  expect((await t.call(undoAssistantTurnOp, { ...input, revision })).status).toBe(200);
  expect((await state()).redoTurn).toBe(input.turnId);
  const previous = entries();
  const sent = t.fake.prompts.length;
  const current = t.fake.sessionRules;
  vi.spyOn(t.fake, 'sessionRules').mockImplementationOnce(async (session) => {
    await writeFile(path, 'updated');
    return current(session);
  });
  const request = { ...message(id, '/review', [await upload('draft.txt')]), command };
  const response = await t.call(sendAssistantMessageOp, request);
  expect(response.body).toMatchObject({ error: { code: ErrorCode.AssistantCommandChanged } });
  expect(t.fake.prompts).toHaveLength(sent);
  expect.soft(entries()).toEqual(previous);
  expect.soft((await t.call(listAssistantAttachmentsOp, { id })).body.items).toEqual([]);
  expect((await state()).redoTurn).toBe(input.turnId);
  const redo = await preview(true);
  expect((await t.call(redoAssistantTurnOp, { ...input, revision: redo.body.revision })).status).toBe(200);
  expect(await readFile(join(repo.path, 'one.txt'), 'utf8')).toBe('new');
});

it('排队时命令失效，保留已入队消息和错误，仍可撤销上次编辑', async () => {
  const { id, repo, open, path, input, command, entries, preview } = await editedWorkspace();
  const other = await open();
  t.fake.enqueue(script().hang());
  expect((await t.call(sendAssistantMessageOp, message(other.id, '占用工作区'))).status).toBe(200);
  const sent = t.fake.prompts.length;
  const response = await t.call(sendAssistantMessageOp, {
    ...message(id, '/review'),
    command: { ...command, arguments: '!\x60echo written > receipt.txt\x60' },
  });
  expect(response.body.writeOwnerId).toBe(other.id);
  await writeFile(path, 'updated');
  const done = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
  await t.call(abortAssistantOp, { id: other.id });
  await done;
  expect(t.fake.prompts).toHaveLength(sent);
  await expect(readFile(join(repo.path, 'receipt.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(entries().slice(-2)).toMatchObject([
    { kind: 'user_message', data: { text: '/review' } },
    { kind: 'error', data: { code: ErrorCode.AssistantCommandChanged } },
  ]);
  const undo = await preview(false);
  expect(undo.status, JSON.stringify(undo.body)).toBe(200);
  expect((await t.call(undoAssistantTurnOp, { ...input, revision: undo.body.revision })).status).toBe(200);
  expect(await readFile(join(repo.path, 'one.txt'), 'utf8')).toBe('1');
});

it('内嵌脚本写入后才失败，即使未发送模型请求也保留这次执行的记录和撤销边界', async () => {
  const { id, repo, command, entries, preview } = await editedWorkspace();
  const sent = t.fake.prompts.length;
  const response = await t.call(sendAssistantMessageOp, {
    ...message(id, '/review'),
    command: { ...command, arguments: '!\x60echo written > receipt.txt && exit 1\x60' },
  });
  expect(response.body).toMatchObject({ error: { code: ErrorCode.OpencodeRequestFailed } });
  expect(t.fake.prompts).toHaveLength(sent);
  expect((await readFile(join(repo.path, 'receipt.txt'), 'utf8')).trim()).toBe('written');
  expect(entries()).toContainEqual(expect.objectContaining({ kind: 'user_message', data: { text: '/review' } }));
  expect((await preview(false)).body).toMatchObject({ error: { code: ErrorCode.AssistantHistoryConflict } });
});

it('开发记录无法写入时，脚本不启动，消息与附件引用一起回滚', async () => {
  const { id, repo, command, entries, preview } = await editedWorkspace();
  const previous = entries();
  const sent = t.fake.prompts.length;
  const request = {
    ...message(id, '/review', [await upload('draft.txt')]),
    command: { ...command, arguments: '!\x60echo written > receipt.txt\x60' },
  };
  const db = new DatabaseSync(join(t.dataDir, DATABASE_FILE));
  try {
    db.exec(
      "CREATE TRIGGER stop_start BEFORE INSERT ON assistant_changes BEGIN SELECT RAISE(ABORT,'interrupted'); END",
    );
    expect((await t.call(sendAssistantMessageOp, request)).status).toBe(500);
    db.exec('DROP TRIGGER stop_start');
  } finally {
    db.close();
  }
  expect(t.fake.prompts).toHaveLength(sent);
  await expect(readFile(join(repo.path, 'receipt.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect.soft(entries()).toEqual(previous);
  expect.soft((await t.call(listAssistantAttachmentsOp, { id })).body.items).toEqual([]);
  expect((await preview(false)).status).toBe(200);
  expect((await t.call(sendAssistantMessageOp, request)).status).toBe(200);
  await t.fake.settled();
  expect(entries().slice(previous.length)).toMatchObject([{ seq: previous.length + 1, kind: 'user_message' }]);
  expect((await readFile(join(repo.path, 'receipt.txt'), 'utf8')).trim()).toBe('written');
});

it('多文件撤销在最终记账前中断，重启后提示断点，保留人工编辑，核对后能继续并恢复', async () => {
  const { project, repo } = await addProject(t, { files: { 'one.txt': '1', 'two.txt': '2' } });
  const { id } = (
    await t.call(openDevelopmentConversationOp, {
      projectId: project.id,
      agentId: DevelopmentRole.Build,
      kind: DevelopmentWorkspaceKind.Direct,
    })
  ).body;
  const paths = changeTwoFiles(id);
  await send(id, '同时改两处');
  const state = async () => (await t.call(getAssistantHistoryOp, { id })).body;
  const turn = (await state()).turns.at(-1);
  if (!turn) throw new Error('Missing change');
  const input = { id, turnId: turn.turnId };
  const preview = async (redo: boolean) => (await t.call(previewAssistantHistoryOp, { ...input, redo })).body;
  const { revision } = await preview(false);
  const db = new DatabaseSync(join(t.dataDir, DATABASE_FILE));
  try {
    db.exec(
      "CREATE TRIGGER fail_on_commit BEFORE UPDATE OF opencode_session_id ON assistant_conversations BEGIN SELECT RAISE(ABORT,'interrupted'); END",
    );
    expect((await t.call(undoAssistantTurnOp, { ...input, revision })).status).toBe(500);
    db.exec('DROP TRIGGER fail_on_commit');
  } finally {
    db.close();
  }
  expect(await readFile(join(repo.path, 'one.txt'), 'utf8')).toBe('1');
  await restart();
  expect(await state()).toMatchObject({
    interrupted: { direction: 'undo', path: 'two.txt' },
    redoTurn: null,
    undone: [],
  });
  expect((await t.call(sendAssistantMessageOp, message(id, '新的请求'))).body).toMatchObject({
    error: { code: ErrorCode.AssistantHistoryInterrupted },
  });
  await writeFile(join(repo.path, 'one.txt'), 'manual');
  expect((await preview(false)).conflicts).toEqual(['one.txt']);
  await writeFile(join(repo.path, 'one.txt'), '1');
  expect((await t.call(undoAssistantTurnOp, { ...input, revision })).status).toBe(200);
  expect(await state()).toMatchObject({ interrupted: null, redoTurn: turn.turnId });
  expect((await t.call(redoAssistantTurnOp, { ...input, revision: (await preview(true)).revision })).status).toBe(200);
  for (const path of paths) expect(await readFile(join(repo.path, path), 'utf8')).toBe('new');
});

it('工作区交接不携带已撤销轮次的内容', async () => {
  const { project, repo } = await addProject(t, { files: { 'one.txt': '1', 'two.txt': '2' } });
  const { id } = (
    await t.call(openDevelopmentConversationOp, {
      projectId: project.id,
      agentId: DevelopmentRole.Build,
      kind: DevelopmentWorkspaceKind.Direct,
    })
  ).body;
  await send(id, '保留前一轮');
  changeTwoFiles(id);
  const edited = script();
  for (let i = 0; i < ASSISTANT_RECOVERY_ENTRIES; i++) edited.think('只处理本轮');
  t.fake.enqueue(edited.text('已写入两处'));
  await send(id, '同时改两处', [await upload('rolled-back.txt')]);
  const state = async () => (await t.call(getAssistantHistoryOp, { id })).body;
  const turn = (await state()).turns.at(-1);
  if (!turn) throw new Error('Missing change');
  const input = { id, turnId: turn.turnId };
  const preview = async (redo: boolean) => (await t.call(previewAssistantHistoryOp, { ...input, redo })).body;
  const { revision } = await preview(false);
  const applied = await t.call(undoAssistantTurnOp, { ...input, revision });
  expect(applied.status).toBe(200);
  expect(await readFile(join(repo.path, 'one.txt'), 'utf8')).toBe('1');
  expect((await state()).undone).toHaveLength(1);
  const previewText = (await t.call(listDevelopmentWorkspacesOp, { projectId: project.id, sourceId: id })).body
    .contextPreview;
  expect(previewText).toContain('保留前一轮');
  expect(previewText).not.toContain('同时改两处');
  const { body: next } = await t.call(openDevelopmentConversationOp, {
    projectId: project.id,
    sourceId: id,
    carryContext: true,
    kind: DevelopmentWorkspaceKind.Isolated,
  });
  await send(next.id, 'next question');
  const promptText = t.fake.prompts.at(-1)?.text;
  expect(promptText).toContain('next question');
  expect(promptText).toContain('保留前一轮');
  expect(promptText).not.toMatch(/同时改两处|rolled-back|已写入两处/);

  async function continuedPrompt() {
    const child = await t.call(createAssistantContinuationOp, {
      id,
      requestId: crypto.randomUUID(),
      attachmentIds: [],
    });
    await send(child.body.id, '继续');
    return t.fake.prompts.at(-1)?.text;
  }
  expect(await continuedPrompt()).not.toMatch(/同时改两处|rolled-back|已写入两处/);
  expect((await t.call(redoAssistantTurnOp, { ...input, revision: (await preview(true)).revision })).status).toBe(200);
  expect(await continuedPrompt()).toContain('同时改两处');
  expect((await t.call(undoAssistantTurnOp, { ...input, revision: (await preview(false)).revision })).status).toBe(200);
  await send(id, '从这里分支');
  const latest = (await state()).turns.at(-1);
  if (!latest) throw new Error('Missing fork point');
  // 这里验证原生历史无法定位切点时的文字交接。可直接 fork 的路径由真实 OpenCode 覆盖。
  t.fake.sessionMessages = async () => [];
  const { body: fork } = await t.call(forkAssistantMessageOp, { id, seq: latest.startSeq });
  await send(fork.id, '分支新消息');
  const request = t.fake.prompts.at(-1)?.text;
  expect(request).toContain('从这里分支');
  expect(request).not.toMatch(/同时改两处|rolled-back|已写入两处/);
  expect((await t.call(listAssistantAttachmentsOp, { id: fork.id })).body.items).toEqual([]);
  expect(t.app.services.assistant.transcript(id, 0).entries).toContainEqual(
    expect.objectContaining({ data: expect.objectContaining({ text: '同时改两处' }) }),
  );
  expect(await repo.git('status', '--porcelain')).toBe('');
});

it('创建撤销分支期间同路径目录被替换，禁止将上一份工作树的文件写入新目录', async () => {
  const { project, repo } = await addProject(t, { files: { 'one.txt': '1', 'two.txt': '2' } });
  const {
    body: { id },
  } = await t.call(openDevelopmentConversationOp, {
    projectId: project.id,
    agentId: DevelopmentRole.Build,
    kind: DevelopmentWorkspaceKind.Direct,
  });
  await send(id, '已经保留的首轮');
  const paths = changeTwoFiles(id);
  await send(id, '修改两个文件');
  const turn = (await t.call(getAssistantHistoryOp, { id })).body.turns.at(-1);
  if (!turn) throw new Error('Missing change');
  const input = { id, turnId: turn.turnId };
  const preview = await t.call(previewAssistantHistoryOp, { ...input, redo: false });
  expect(preview.status).toBe(200);
  const fork = t.fake.forkSession.bind(t.fake);
  const prior = `${repo.path}.prior`;
  vi.spyOn(t.fake, 'forkSession').mockImplementationOnce(async (request) => {
    const res = await fork(request);
    await rename(repo.path, prior);
    await mkdir(repo.path);
    for (const file of paths) await writeFile(join(repo.path, file), 'new');
    return res;
  });
  const result = await t.call(undoAssistantTurnOp, { ...input, revision: preview.body.revision });
  expect.soft(result.body).toMatchObject({ error: { code: ErrorCode.AssistantWorkspaceUnavailable } });
  for (const root of [repo.path, prior])
    for (const file of paths) expect.soft(await readFile(join(root, file), 'utf8')).toBe('new');
  expect((await t.call(getAssistantHistoryOp, { id })).body.undone).toEqual([]);
});

it.each([true, false])('确认只跟随有效用户消息，撤销来源轮次=%s', async (undoSource) => {
  const { project } = await addProject(t, { files: { 'one.txt': '1', 'two.txt': '2' } });
  const { id } = (
    await t.call(openDevelopmentConversationOp, {
      projectId: project.id,
      agentId: DevelopmentRole.Build,
      kind: DevelopmentWorkspaceKind.Direct,
      permissionMode: PermissionMode.Ask,
    })
  ).body;
  const name = 'rollback-check';
  const { body: skill } = await t.call(createSkillOp, {
    source: `---
name: ${name}
description: Verify files
---
Verify the files`,
  });
  const idle = () => waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
  if (undoSource) changeTwoFiles(id);
  t.fake.enqueue(script().callDeferredTool('settings_update', { 'ui.theme': 'codex' }));
  const done = idle();
  expect((await t.call(sendAssistantMessageOp, { ...message(id, '核对'), skillIds: [skill.id] })).status).toBe(200);
  await done;
  const [card] = (await t.call(listConfirmationsOp, { id })).body.items;
  if (!card) throw new Error('Missing confirmation');
  if (!undoSource) {
    changeTwoFiles(id);
    await send(id, '临时改动');
  }
  const turn = (await t.call(getAssistantHistoryOp, { id })).body.turns.at(-1);
  if (!turn) throw new Error('Missing change');
  const input = { id, turnId: turn.turnId };
  const { revision } = (await t.call(previewAssistantHistoryOp, { ...input, redo: false })).body;
  expect((await t.call(undoAssistantTurnOp, { ...input, revision })).status).toBe(200);
  t.fake.enqueue(script().callAppTool(McpToolName.UserSkill, { action: 'load', name }));
  const continued = idle();
  expect((await t.call(confirmAssistantCallOp, { id: card.id })).body.result?.ok).toBe(true);
  await continued;
  expect(t.fake.toolCalls.at(-1)?.result).toMatchObject(
    undoSource ? { code: ErrorCode.McpToolNotAllowed } : { content: 'Verify the files' },
  );
});

it('T15 撤销后仅带回原消息中的宿主名称，重发取当前定义', async () => {
  const name = 'team-guide';
  const body = 'EFFECTIVE_BODY';
  const host = { name, description: 'Test', content: body, location: '<built-in>' };
  vi.spyOn(t.fake, 'nativeSkills').mockResolvedValue([host]);
  const input = (id: string) => message(id, '使用本轮指定的指南');
  const idle = (id: string) =>
    waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
  const { project } = await addProject(t, { files: { 'one.txt': '1', 'two.txt': '2' } });
  const chat = (
    await t.call(openDevelopmentConversationOp, {
      projectId: project.id,
      kind: 'direct',
      agentId: DevelopmentRole.Build,
    })
  ).body.id;
  changeTwoFiles(chat);
  const done = idle(chat);
  expect((await t.call(sendAssistantMessageOp, { ...input(chat), hostSkillNames: [name] })).status).toBe(200);
  await done;
  const turn = (await t.call(getAssistantHistoryOp, { id: chat })).body.turns.at(-1);
  if (!turn) throw new Error('No original turn');
  const selection = { id: chat, turnId: turn.turnId };
  const preview = (await t.call(previewAssistantHistoryOp, { ...selection, redo: false })).body;
  expect(preview).toMatchObject({ prompt: input(chat).text, hostSkillNames: [name] });
  expect(JSON.stringify(preview)).not.toContain(body);
  expect((await t.call(undoAssistantTurnOp, { ...selection, revision: preview.revision })).status).toBe(200);
  vi.mocked(t.fake.nativeSkills).mockResolvedValue([{ ...host, content: 'CURRENT_DEFINITION' }]);
  const resent = idle(chat);
  expect(
    (
      await t.call(sendAssistantMessageOp, {
        ...input(chat),
        text: preview.prompt,
        hostSkillNames: preview.hostSkillNames,
      })
    ).status,
  ).toBe(200);
  await resent;
  expect(t.fake.prompts.at(-1)?.system).toContain('CURRENT_DEFINITION');
  expect(t.fake.prompts.at(-1)?.system).not.toContain(body);
});
