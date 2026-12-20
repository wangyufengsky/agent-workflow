import {
  createAssistantMemoryOp,
  createConversationOp,
  deleteAssistantMemoryOp,
  searchConversationsOp,
  sendAssistantMessageOp,
  unifiedSearchOp,
  updateAssistantMemoryOp,
} from '@aw/shared';
import { afterEach, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

let app: TestApp | undefined;
afterEach(() => app?.close());

it('使用 FTS5 trigram 检索记忆、对话，并在 1–2 字短词查询时自动回退到精确子串匹配', async () => {
  app = await createTestApp();
  const t = app;
  const { project } = await addProject(t);

  const memory = (
    await t.call(createAssistantMemoryOp, {
      projectId: project.id,
      content: '订单退款金额统一采用银行家四舍五入保留两位小数',
    })
  ).body;

  const conversation = (await t.call(createConversationOp, { projectId: project.id })).body;
  t.fake.enqueue(script().text('已在结算模块中确认四舍五入逻辑位于 rounding.ts。'));
  expect(
    (
      await t.call(sendAssistantMessageOp, {
        id: conversation.id,
        text: '请帮我查一下退款四舍五入在哪里实现',
        context: { page: 'home', params: {} },
      })
    ).status,
  ).toBe(200);
  await t.fake.settled();

  // 3+ 字 CJK 查询走 FTS5 trigram
  const ftsUnified = (await t.call(unifiedSearchOp, { q: '四舍五入' })).body;
  expect(ftsUnified.memories).toEqual([expect.objectContaining({ id: memory.id, projectId: project.id })]);
  expect(ftsUnified.memories[0]?.snippet).toContain('四舍五入');

  const ftsChats = (await t.call(searchConversationsOp, { q: '四舍五入', offset: 0 })).body;
  expect(ftsChats.items.some((hit) => hit.id === conversation.id && hit.snippet.includes('四舍五入'))).toBe(true);

  // 2 字短词查询自动回退到子串匹配，不漏召回
  const shortUnified = (await t.call(unifiedSearchOp, { q: '退款' })).body;
  expect(shortUnified.memories).toEqual([expect.objectContaining({ id: memory.id })]);

  const shortChats = (await t.call(searchConversationsOp, { q: '退款', offset: 0 })).body;
  expect(shortChats.items.some((hit) => hit.id === conversation.id)).toBe(true);

  // 更新记忆和追加对话刷新索引时，rowid 触发器同步替换旧 FTS5 条目
  expect(
    (
      await t.call(updateAssistantMemoryOp, {
        id: memory.id,
        content: '订单退款统一改用向下取整保留两位小数',
      })
    ).status,
  ).toBe(200);
  expect((await t.call(unifiedSearchOp, { q: '四舍五入' })).body.memories).toEqual([]);
  expect((await t.call(unifiedSearchOp, { q: '向下取整' })).body.memories).toEqual([
    expect.objectContaining({ id: memory.id }),
  ]);

  t.fake.enqueue(script().text('补充确认：已改为向下取整实现。'));
  expect(
    (
      await t.call(sendAssistantMessageOp, {
        id: conversation.id,
        text: '同步记录一下新的取整规则',
        context: { page: 'home', params: {} },
      })
    ).status,
  ).toBe(200);
  await t.fake.settled();
  expect((await t.call(searchConversationsOp, { q: '向下取整', offset: 0 })).body.items).toEqual([
    expect.objectContaining({ id: conversation.id }),
  ]);

  // 删除记忆后，SQLite 触发器同步清理 FTS5 索引
  expect((await t.call(deleteAssistantMemoryOp, { id: memory.id })).status).toBe(204);
  const afterDelete = (await t.call(unifiedSearchOp, { q: '向下取整' })).body;
  expect(afterDelete.memories).toEqual([]);
});
