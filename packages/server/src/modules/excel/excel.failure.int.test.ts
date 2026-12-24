import { once } from 'node:events';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import {
  AssistantPage,
  abortAssistantOp,
  createConversationOp,
  ErrorCode,
  excelScriptOutputSchema,
  McpToolName,
  PermissionDecision,
  PermissionMode,
  replyAssistantPermissionOp,
  ServerEventType,
  sendAssistantMessageOp,
  updateSkillOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { setupExcelAction } from '../../../test/helpers/excel-action.ts';

let t: TestApp;
beforeEach(async () => {
  t = await createTestApp();
});
afterEach(() => t.close());
const tool = McpToolName.RunExcelScript;

it('拒绝、取消、依赖缺失和 Skill 换版均不发布文件，旧审批不可继续', async () => {
  const { id, send, ask, plan, idle, skill, source, files } = await setupExcelAction(t);
  const permission = await ask({ ...plan, mode: 'run' });
  const done = idle();
  await t.call(replyAssistantPermissionOp, {
    id,
    permissionId: permission.permissionId,
    reply: PermissionDecision.Reject,
  });
  await done;
  expect(t.fake.toolCalls.at(-1)?.result).toMatchObject({ code: ErrorCode.McpToolNotAllowed });
  const pending = await ask({ ...plan, mode: 'run' });
  await t.call(abortAssistantOp, { id });
  expect(
    (
      await t.call(replyAssistantPermissionOp, {
        id,
        permissionId: pending.permissionId,
        reply: PermissionDecision.Once,
      })
    ).status,
  ).toBe(404);
  await t.fake.settled();
  async function call(input: Record<string, unknown>) {
    const ended = idle();
    t.fake.enqueue(script().callDeferredTool(tool, input));
    await send();
    await ended;
    return t.fake.toolCalls.at(-1)?.result;
  }
  const preview = excelScriptOutputSchema.parse(await call(plan));
  await t.call(updateSkillOp, { id: skill.id, source, files: files(' ') });
  expect(await call({ mode: 'run', plan_id: preview.plan_id })).toMatchObject({
    code: ErrorCode.ValidationFailed,
    message: expect.stringContaining('changed'),
  });
  await t.call(updateSkillOp, { id: skill.id, source, files: files(' ', ['aw-missing-executable-for-test']) });
  expect(await call(plan)).toMatchObject({
    code: ErrorCode.SkillInvalid,
    message: expect.stringContaining('unavailable'),
  });
  expect(t.app.services.assistant.files(id)).toEqual([]);
});

it('缺失、重复、未知 ID、畸形响应和 CLI 失败整批拒绝，不暴露进程 stderr', async () => {
  const { plan, skill, attachment_id, source, files, secret } = await setupExcelAction(t);
  const {
    body: { id },
  } = await t.call(createConversationOp, { permissionMode: PermissionMode.Full });
  for (const problem of [
    'replies.pop()',
    'replies.push(replies[0])',
    'replies[0].id="other"',
    'delete replies[0].status',
    'process.exit(2)',
    'replies[0].value={id:2**54}',
    'fs.writeFileSync(process.env.AW_RESULT_FILE,Buffer.from([0xff]));process.exit(0)',
  ]) {
    await t.call(updateSkillOp, { id: skill.id, source, files: files(problem) });
    const done = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
    t.fake.enqueue(script().callDeferredTool(tool, { ...plan, mode: 'run' }));
    await t.call(sendAssistantMessageOp, {
      id,
      skillIds: [skill.id],
      attachmentIds: [attachment_id],
      text: '核对',
      context: { page: AssistantPage.Home, params: {} },
    });
    await done;
    expect(t.fake.toolCalls.at(-1)?.isError).toBe(true);
    expect(t.app.services.assistant.files(id)).toEqual([]);
  }
  expect(JSON.stringify(t.fake.toolCalls)).not.toContain(secret);
}, 60_000);

it('停止正在运行的 Skill 会终止其 CLI，清理本轮临时文件且不发布副本', async () => {
  const { skill, attachment_id, plan, source, files, name } = await setupExcelAction(t);
  const {
    body: { id },
  } = await t.call(createConversationOp, { permissionMode: PermissionMode.Full });
  // CLI 在本机 HTTP 连接上等待。连接建立说明进程已经启动，断开说明停止已到达子进程。
  const running = Promise.withResolvers<string>();
  const closed = Promise.withResolvers<void>();
  const gate = createServer((req, res) => {
    res.once('close', () => closed.resolve());
    running.resolve(decodeURIComponent(req.url?.slice(1) ?? ''));
  });
  gate.listen(0, '127.0.0.1');
  try {
    await once(gate, 'listening');
    const addr = gate.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected a local listener');
    const child = `require("node:http").get("http://127.0.0.1:${addr.port}/"+encodeURIComponent(process.env.AW_INPUT_FILE),r=>r.resume())`;
    await t.call(updateSkillOp, {
      id: skill.id,
      source,
      files: files(`require('node:child_process').execFileSync(process.execPath,['-e',${JSON.stringify(child)}]);`),
    });
    t.fake.enqueue(script().callDeferredTool(tool, { ...plan, mode: 'run' }));
    const progress = waitForEvent(
      t.app.events,
      ServerEventType.AssistantUpdated,
      (c) => c.id === id && c.excelProgress?.phase === 'action',
    );
    await t.call(sendAssistantMessageOp, {
      id,
      skillIds: [skill.id],
      attachmentIds: [attachment_id],
      text: '核对',
      context: { page: AssistantPage.Home, params: {} },
    });
    expect((await progress).excelProgress).toMatchObject({ processed: 0, total: 11, rows: 3, skill: name });
    const path = await running.promise;
    expect((await stat(path)).size).toBeGreaterThan(0);
    const done = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
    await t.call(abortAssistantOp, { id });
    await Promise.all([done, closed.promise, t.fake.settled()]);
    await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(t.app.services.assistant.files(id)).toEqual([]);
  } finally {
    gate.closeAllConnections();
    gate.close();
  }
});
