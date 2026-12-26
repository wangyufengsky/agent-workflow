import {
  confirmAssistantCallOp,
  createConversationOp,
  ErrorCode,
  listConfirmationsOp,
  listWorkbenchNotesOp,
  saveWorkbenchNoteOp,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { createTestApp } from '../../../test/helpers/app.ts';
import { describeTool, runDeferredTool } from '../../../test/helpers/assistant-tools.ts';

it('个人笔记允许主会话新建和明确追加，不能借已有 ID 覆写正文，页面仍可手动编辑', async () => {
  const t = await createTestApp();
  try {
    const id = (await t.call(createConversationOp, {})).body.id;
    const notes = async () => (await t.call(listWorkbenchNotesOp, {})).body.items;
    const cards = async () => (await t.call(listConfirmationsOp, { id })).body.items;
    const name = 'workbench_saveNote';
    const { inputSchema } = await describeTool(t, id, name);
    const save = (args: Record<string, unknown>) => runDeferredTool(t, id, name, args);
    const original = { title: '我的笔记', content: '人工记录' };
    const note = (await t.call(saveWorkbenchNoteOp, original)).body;
    const edit = { id: note.id, title: note.title, content: '另作补充' };
    for (const request of [edit, { ...edit, append: false }]) {
      expect(await save(request)).toMatchObject({
        isError: true,
        body: { code: ErrorCode.ValidationFailed, details: { issues: [{ path: ['append'] }], inputSchema } },
      });
      expect(await cards()).toEqual([]);
      expect(await notes()).toEqual([note]);
    }
    expect(await save({ ...edit, append: true })).toMatchObject({ body: { status: 'needs_confirmation' } });
    const [card] = await cards();
    if (!card) throw new Error('Missing note approval');
    expect(card.operationId).toBe(saveWorkbenchNoteOp.id);
    expect(await notes()).toEqual([note]);
    expect((await t.call(confirmAssistantCallOp, { id: card.id })).body.result).toMatchObject({ ok: true });
    const appended = await notes();
    expect(appended).toMatchObject([{ id: note.id, content: '人工记录\n\n另作补充' }]);
    expect(
      (await t.call(saveWorkbenchNoteOp, { ...edit, updatedAt: appended[0]?.updatedAt, content: '用户自行修改' })).body
        .content,
    ).toBe('用户自行修改');
    expect(await save({ title: '新建', content: '新笔记' })).toMatchObject({ body: { status: 'needs_confirmation' } });
    const pending = (await cards()).find((item) => item.id !== card.id);
    if (!pending) throw new Error('Missing create approval');
    expect((await t.call(confirmAssistantCallOp, { id: pending.id })).body.result).toMatchObject({ ok: true });
    expect((await notes()).map((item) => item.content).sort()).toEqual(['新笔记', '用户自行修改'].sort());
  } finally {
    await t.close();
  }
});
