import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  ASSISTANT_RECOVERY_ENTRIES,
  ATTACHMENT_NAME_HEADER,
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
  undoAssistantTurnOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';
import { DATABASE_FILE } from '../../core/db/database.ts';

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
