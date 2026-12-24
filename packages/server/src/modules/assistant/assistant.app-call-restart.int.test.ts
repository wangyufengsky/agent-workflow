import {
  ASSISTANT_RECOVERY_ENTRIES,
  AssistantPage,
  AttemptStatus,
  abortAssistantOp,
  cancelAssistantCallOp,
  GitReviewTarget,
  listConfirmationsOp,
  listGitReviewsOp,
  MCP_APP_CALL,
  MCP_ASSISTANT_TOOL_PREFIX,
  MCP_CALL_ARG,
  MCP_SESSION_ARG,
  McpToolName,
  OPENCODE_AGENT_NAME,
  PermissionMode,
  sendAssistantMessageOp,
  setConversationPermissionModeOp,
  TranscriptEntryKind,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp } from '../../../test/helpers/app.ts';
import { threeCheckouts } from '../../../test/helpers/checkouts.ts';
import { callTool, connectMcp } from '../../../test/helpers/mcp.ts';

for (const permissionMode of [PermissionMode.Ask, PermissionMode.Full])
  it.each([0, ASSISTANT_RECOVERY_ENTRIES])(
    `P6 ${permissionMode} 重启前追加 %i 条历史，同一次已处理的调用不能重新发起审查`,
    async (extra) => {
      let t = await createTestApp();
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
        await send('审查这里的修改');
        await t.fake.settled();
        const calls = () =>
          t.app.services.assistant
            .history(id)
            .entries.flatMap((e) =>
              e.kind === TranscriptEntryKind.ToolCall && e.data.tool === MCP_ASSISTANT_TOOL_PREFIX + name
                ? [e.data.callId]
                : [],
            );
        const [callId] = calls();
        expect(calls()).toHaveLength(1);
        const sessionId = t.app.services.assistant.recordOf(id).opencodeSessionId;
        if (!sessionId || !callId) throw new Error('Missing native identity');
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
        } finally {
          await mcp.close();
          await t.call(abortAssistantOp, { id });
        }
      } finally {
        await t.close();
      }
    },
  );
