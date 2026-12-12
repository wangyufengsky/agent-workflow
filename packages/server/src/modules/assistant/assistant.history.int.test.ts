import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  ATTACHMENT_NAME_HEADER,
  createConversationOp,
  DevelopmentRole,
  DevelopmentWorkspaceKind,
  deleteConversationOp,
  ErrorCode,
  forkAssistantMessageOp,
  getAssistantHistoryOp,
  listAssistantAttachmentsOp,
  openDevelopmentConversationOp,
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

it('从通用助手的指定回复分支，删除来源与重启后仍只保留选定范围的消息和附件', async () => {
  const { id } = (await t.call(createConversationOp, {})).body;
  const upload = async (name: string) =>
    (
      await t.request({
        method: 'POST',
        url: '/attachments',
        headers: { 'content-type': 'application/octet-stream', [ATTACHMENT_NAME_HEADER]: name },
        payload: name,
      })
    ).json().id;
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

it('多文件撤销在最终记账前中断，重启后提示断点，保留人工编辑，核对后能继续并恢复', async () => {
  const { project, repo } = await addProject(t, { files: { 'one.txt': '1', 'two.txt': '2' } });
  const { id } = (
    await t.call(openDevelopmentConversationOp, {
      projectId: project.id,
      agentId: DevelopmentRole.Build,
      kind: DevelopmentWorkspaceKind.Direct,
    })
  ).body;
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
