import {
  AssistantConfirmationStatus,
  AssistantPage,
  AssistantTurnStatus,
  createConversationOp,
  DevelopmentRole,
  GitReviewTarget,
  listConfirmationsOp,
  listGitReviewsOp,
  MCP_APP_CALL,
  MCP_APP_TOOLS,
  MCP_ASSISTANT_TOOL_PREFIX,
  ServerEventType,
  sendAssistantMessageOp,
  startGitReviewOp,
  TranscriptEntryKind,
  updateSettingsOp,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { createTestApp } from '../../../test/helpers/app.ts';
import { threeCheckouts } from '../../../test/helpers/checkouts.ts';
import { compactionProvider, type ToolReply } from '../../../test/helpers/compaction-provider.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';

// 取内置审查章节的正文片段。只数标题会漏掉系统提示和工具结果分别注入相同正文的情况。
const excerpts = [
  'For past reports, use `gitReviews_list`',
  'Read the status and report with `gitReviews_get`',
  'The user manages finding disposition in the Git workbench.',
];

it('@opencode T04 项目和 Build 只在按需加载后收到一份审查正文，跨轮申请沿用同一份方法', async () => {
  const provider = compactionProvider();
  const t = await createTestApp({ realOpencode: true, env: await provider.start() });
  try {
    await t.app.start(t.port);
    expect((await t.call(updateSettingsOp, { 'ai.defaultModel': 'fixture/inventory' })).status).toBe(200);
    const { project, b } = await threeCheckouts(t);
    const projectId = project.id;
    const chat = (await t.call(createConversationOp, { projectId })).body;
    const target = { kind: GitReviewTarget.Worktree, workspaceId: b.workspace.id };
    for (const id of [chat.id, b.id]) {
      async function send(text: string, call: ToolReply) {
        const offset = provider.requests.length;
        const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
        provider.inventory.push(call);
        const context = { page: AssistantPage.Home, params: {} };
        expect((await t.call(sendAssistantMessageOp, { id, text, context })).status).toBe(200);
        const state = await idle;
        expect(state.usage.latest?.status).toBe(AssistantTurnStatus.Completed);
        expect(state.agent?.role).toBe(id === b.id ? DevelopmentRole.Build : undefined);
        return provider.requests.slice(offset).filter((r) => r.tools.length);
      }

      const name = MCP_ASSISTANT_TOOL_PREFIX + MCP_APP_TOOLS;
      const result = waitForEvent(
        t.app.events,
        ServerEventType.AssistantTranscript,
        (event) =>
          event.conversationId === id && event.entries.some((entry) => entry.kind === TranscriptEntryKind.ToolResult),
      );
      const [requests, transcript] = await Promise.all([
        send('审查一下刚改的退款逻辑', { name, args: { action: 'describe', query: 'git-review' } }),
        result,
      ]);
      const initial = requests[0];
      const reply = requests.at(-1)?.messages.at(-1);
      expect(initial?.tools).toContainEqual(expect.objectContaining({ function: expect.objectContaining({ name }) }));
      expect(reply?.role).toBe('tool');
      const receipt = transcript.entries.find((entry) => entry.kind === TranscriptEntryKind.ToolResult);
      if (receipt?.kind !== TranscriptEntryKind.ToolResult) throw new Error('Missing review guide');
      expect(receipt.data).toMatchObject({ tool: name, status: 'completed', callId: reply?.tool_call_id });
      const described = JSON.parse(receipt.data.output ?? '');
      expect(described).toMatchObject({
        guide: expect.stringContaining('## Git review'),
        tools: expect.arrayContaining([
          expect.objectContaining({ name: 'gitReviews_start', inputSchema: expect.any(Object) }),
        ]),
      });
      expect(JSON.stringify(described.tools)).not.toContain('permissionMode');
      expect(JSON.stringify(described.tools)).not.toContain('gitReviews_setPermissionMode');
      expect((await t.call(listConfirmationsOp, { id })).body.items).toEqual([]);
      const followup = await send('按这个方法申请审查第二个独立工作区，等我确认。', {
        name: MCP_ASSISTANT_TOOL_PREFIX + MCP_APP_CALL,
        args: { name: 'gitReviews_start', args: { target } },
      });
      for (const excerpt of excerpts) {
        expect(JSON.stringify(initial)).not.toContain(excerpt);
        expect(JSON.stringify(reply?.content)).toContain(excerpt);
        for (const request of [...requests.slice(1), ...followup])
          expect(JSON.stringify(request).split(excerpt)).toHaveLength(2);
      }
      const cards = (await t.call(listConfirmationsOp, { id })).body.items;
      expect(cards).toMatchObject([
        {
          operationId: startGitReviewOp.id,
          status: AssistantConfirmationStatus.Pending,
          input: { id: projectId, target },
          gitTarget: { workspaceId: b.workspace.id, branch: b.initial.branch, head: b.initial.head },
        },
      ]);
      const confirmation = followup.at(-1)?.messages.at(-1);
      expect(confirmation?.role).toBe('tool');
      expect(JSON.stringify(confirmation?.content)).toContain(cards[0]?.id);
      expect((await t.call(listGitReviewsOp, { id: projectId })).body.items).toEqual([]);
    }
  } finally {
    await t.close();
    await provider.close();
  }
});
