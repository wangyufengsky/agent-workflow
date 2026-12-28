import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  ASSISTANT_CONVERSATIONS_DIR,
  ASSISTANT_DIR,
  ASSISTANT_RECOVERY_ENTRIES,
  AssistantPage,
  AttemptStatus,
  abortAssistantOp,
  cancelAssistantCallOp,
  createConversationOp,
  GitReviewTarget,
  listConfirmationsOp,
  listDecksQuerySchema,
  listGitReviewsOp,
  MCP_APP_CALL,
  MCP_ASSISTANT_TOOL_PREFIX,
  MCP_CALL_ARG,
  MCP_SESSION_ARG,
  McpToolName,
  OPENCODE_AGENT_NAME,
  PermissionMode,
  ServerEventType,
  sendAssistantMessageOp,
  setConversationPermissionModeOp,
  TranscriptEntryKind,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { createFakeOpencode, type FakeOpencode, script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp } from '../../../test/helpers/app.ts';
import { threeCheckouts } from '../../../test/helpers/checkouts.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { callTool, connectMcp } from '../../../test/helpers/mcp.ts';
import { type AppToolEvent, OpencodeEventType, ToolCallStatus } from '../opencode/index.ts';

const wrapper = MCP_ASSISTANT_TOOL_PREFIX + MCP_APP_CALL;

/** 保留原生消息和 MCP 请求。仅模拟 SSE 在抵达 AW 前中断。 */
function dropEvents(fake: FakeOpencode, skip: (event: AppToolEvent) => boolean) {
  const subscribe = fake.subscribe.bind(fake);
  fake.subscribe = (listener) =>
    subscribe((event) => {
      if (event.type === OpencodeEventType.Tool && event.tool === wrapper && skip(event)) return;
      listener(event);
    });
  return () => {
    fake.subscribe = subscribe;
  };
}

it('异常退出后补齐有默认参数的 app_call 回执，保留原调用并忽略重复终态', async () => {
  const fake = createFakeOpencode();
  let delayed: AppToolEvent | undefined;
  const restore = dropEvents(fake, (event) => {
    if (event.status !== ToolCallStatus.Completed) return false;
    delayed = event;
    return true;
  });
  let t = await createTestApp({ fake });
  try {
    const { id } = (await t.call(createConversationOp, {})).body;
    const send = async (text: string) => {
      const context = { page: AssistantPage.Home, params: {} };
      expect((await t.call(sendAssistantMessageOp, { id, text, context })).status).toBe(200);
      await fake.settled();
    };
    const name = 'decks_list';
    fake.enqueue(script().callDeferredTool(name, {}));
    await send('列出文稿');
    if (!delayed) throw new Error('Missing native tool result');
    expect(delayed.input.name).toBe(name);
    expect(delayed.input.args).toEqual({});
    const { callId, messageId, output } = delayed;
    const tools = () =>
      t.app.services.assistant
        .history(id)
        .entries.filter((e) => e.kind === TranscriptEntryKind.ToolCall || e.kind === TranscriptEntryKind.ToolResult);
    const tool = MCP_ASSISTANT_TOOL_PREFIX + name;
    const call = {
      messageId,
      kind: TranscriptEntryKind.ToolCall,
      data: { tool, callId, input: listDecksQuerySchema.parse({}) },
    };
    expect(tools()).toMatchObject([call]);
    // 正常停机会为未完成调用补中断事件。还原关机前的转录，模拟未及清理的进程退出。
    const { dataDir } = t;
    const file = join(dataDir, ASSISTANT_DIR, ASSISTANT_CONVERSATIONS_DIR, `${id}.jsonl`);
    const beforeStop = await readFile(file);
    await t.close();
    await writeFile(file, beforeStop);
    restore();
    t = await createTestApp({ dataDir, fake });
    fake.enqueue(script().text('继续'));
    await send('继续');
    fake.replay([delayed, delayed]);
    expect(tools()).toMatchObject([
      call,
      {
        messageId,
        kind: TranscriptEntryKind.ToolResult,
        data: { tool, callId, status: ToolCallStatus.Completed, output },
      },
    ]);
    expect(fake.toolCalls.filter((c) => c.requestedName === name)).toHaveLength(1);
  } finally {
    await t.close();
  }
});

const delivery = [
  { scenario: '正常记录', extra: 0 },
  { scenario: '正常记录', extra: ASSISTANT_RECOVERY_ENTRIES },
  { scenario: '缺少终态', extra: 0 },
  { scenario: '工具 SSE 丢失', extra: 0 },
] as const;

for (const permissionMode of [PermissionMode.Ask, PermissionMode.Full])
  it.each(delivery)(
    `P6 ${permissionMode} $scenario，重启前追加 $extra 条历史，同一次已处理的调用不能重新发起审查`,
    async ({ extra, scenario }) => {
      const native = createFakeOpencode();
      const restore = dropEvents(
        native,
        (event) => scenario === '工具 SSE 丢失' || (scenario === '缺少终态' && event.status !== ToolCallStatus.Running),
      );
      let t = await createTestApp({ fake: native });
      try {
        const { project, b } = await threeCheckouts(t);
        const { id } = b;
        const send = async (text: string) => {
          expect(
            (await t.call(sendAssistantMessageOp, { id, text, context: { page: AssistantPage.Home, params: {} } }))
              .status,
          ).toBe(200);
        };
        const cards = async () => (await t.call(listConfirmationsOp, { id })).body.items;
        const reports = async () => (await t.call(listGitReviewsOp, { id: project.id })).body.items;
        const snapshot = async () => ({
          cards: (await cards()).map(({ id, status }) => ({ id, status })),
          reports: (await reports()).map(({ id, status }) => ({ id, status })),
        });
        const report = () =>
          t.fake.enqueue(script().callTool(McpToolName.SubmitFindings, { summary: '已核实', findings: [] }), {
            agent: OPENCODE_AGENT_NAME.code_reviewer,
          });
        const name = 'gitReviews_start';
        const args = { target: { kind: GitReviewTarget.Worktree } };
        expect((await t.call(setConversationPermissionModeOp, { id, permissionMode })).status).toBe(200);
        if (permissionMode === PermissionMode.Full) report();
        t.fake.enqueue(script().callDeferredTool(name, args));
        // 审查结束会单独唤醒开发会话。原生请求结束时，应用可能还在复核工作区，尚未发送回传。
        const reply = '已收到审查结论。';
        const returned =
          permissionMode === PermissionMode.Full
            ? waitForEvent(
                t.app.events,
                ServerEventType.AssistantUpdated,
                (c) =>
                  c.id === id &&
                  !c.busy &&
                  t.app.services.assistant
                    .history(id)
                    .entries.some((entry) => entry.kind === TranscriptEntryKind.Text && entry.data.text === reply),
              )
            : undefined;
        if (returned) t.fake.enqueue(script().text(reply));
        await send('审查这里的修改');
        await returned;
        await t.fake.settled();
        restore();
        const sessionId = t.app.services.assistant.recordOf(id).opencodeSessionId;
        if (!sessionId) throw new Error('Missing native session');
        const messages = await native.sessionMessages({ sessionId, directory: b.directory });
        const calls = messages.flatMap((m) =>
          m.parts.flatMap((p) => (p.type === 'tool' && p.tool === wrapper ? [p] : [])),
        );
        expect(calls).toHaveLength(1);
        const [original] = calls;
        if (!original) throw new Error('Missing original review call');
        const { callID: callId } = original;
        expect(original.state).toMatchObject({ status: 'completed', input: { name, args } });
        if (scenario !== '工具 SSE 丢失') {
          const projected = t.app.services.assistant
            .history(id)
            .entries.flatMap((e) =>
              e.kind === TranscriptEntryKind.ToolCall && e.data.tool === MCP_ASSISTANT_TOOL_PREFIX + name
                ? [e.data.callId]
                : [],
            );
          expect(projected).toEqual([callId]);
        }
        if (permissionMode === PermissionMode.Ask) {
          const [card] = await cards();
          if (!card) throw new Error('Missing review approval');
          expect((await t.call(cancelAssistantCallOp, { id: card.id })).status).toBe(200);
          await t.fake.settled();
          expect(await reports()).toEqual([]);
        } else {
          expect(await reports()).toMatchObject([{ workspaceId: b.workspace.id, status: AttemptStatus.Succeeded }]);
          expect(await cards()).toEqual([]);
        }
        const prior = await snapshot();
        const filler = script();
        for (let i = 0; i < extra; i++) filler.think('整理已有信息');
        t.fake.enqueue(filler.text('已整理'));
        await send('仅整理已有信息，不再审查');
        await t.fake.settled();
        const { dataDir, fake } = t;
        await t.close();
        t = await createTestApp({ dataDir, fake });
        t.fake.enqueue(script().hang());
        await send('继续仅整理以上信息');
        expect(t.app.services.assistant.recordOf(id).opencodeSessionId).toBe(sessionId);
        if (permissionMode === PermissionMode.Full) report();
        // 模拟桥接重放原请求。允许明确拒绝或复用旧结果，不能改变已结束的审批和实际报告。
        const mcp = await connectMcp(t.assistantMcpUrl, t.app.assistantMcpToken);
        try {
          await callTool(mcp, MCP_APP_CALL, { name, args, [MCP_SESSION_ARG]: sessionId, [MCP_CALL_ARG]: callId });
          expect(await snapshot()).toEqual(prior);
          if (permissionMode === PermissionMode.Full) {
            const [review] = prior.reports;
            expect(native.prompts.filter((p) => p.text.includes(`/git/reviews/${review?.id}`))).toHaveLength(1);
          }
        } finally {
          await mcp.close();
          await t.call(abortAssistantOp, { id });
        }
      } finally {
        await t.close();
      }
    },
  );
