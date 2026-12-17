import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  AttemptKind,
  createConversationOp,
  deleteConversationOp,
  ErrorCode,
  getAssistantContextOp,
  getAttemptContextOp,
  MCP_SESSION_ARG,
  OPENCODE_APPROVER_AGENT,
  OPENCODE_COMPANION_AGENT,
  OPENCODE_DATABASE_INVESTIGATOR_AGENT,
  OPENCODE_DOCUMENT_AGENT,
  OPENCODE_IMAGE_AGENT,
  ServerEventType,
  SessionAgent,
  sendAssistantMessageOp,
} from '@aw/shared';
import type { Messages } from '@aw/shared/context';
import { expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { handoffReply } from '../../../test/helpers/continuity-model.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { callTool, connectMcp } from '../../../test/helpers/mcp.ts';
import { addProject } from '../../../test/helpers/tasks.ts';
import { handoffWindow, recordWindow, windowScope } from '../../../test/helpers/window.ts';
import { DATABASE_FILE } from '../../core/db/database.ts';
import { SessionPurpose } from './opencode.dispatch.ts';
import { OpencodeEventType } from './opencode.events.ts';

const model = 'opencode/fake-model';
async function scope(t: TestApp, directory: string, sessionId?: string) {
  if (sessionId) return (await windowScope(t, directory, sessionId)).json();
  return (
    await t.app.server.inject({
      method: 'GET',
      url: '/internal/context/policy',
      query: { directory },
      headers: { authorization: 'Bearer ' + t.app.mcpToken },
    })
  ).json();
}
it.each(['attempt', 'assistant'] as const)(
  '%s 在自己的物理会话回查原文，发布摘要后抽屉仍读取同一归属',
  async (kind) => {
    const t = await createTestApp();
    const db = new DatabaseSync(join(t.dataDir, DATABASE_FILE), { readOnly: true });
    const done = Promise.withResolvers<{ error: undefined }>();
    const worker = Promise.withResolvers<{ sessionId: string; signal: AbortSignal }>();
    const release = Promise.withResolvers<string>();
    const mcp = await connectMcp(
      kind === 'attempt' ? t.mcpUrl : t.assistantMcpUrl,
      kind === 'attempt' ? t.app.mcpToken : t.app.assistantMcpToken,
    );
    try {
      let ownerId: string, sessionId: string, directory: string;
      if (kind === 'attempt') {
        const { project } = await addProject(t);
        t.fake.enqueue(script().hang());
        const attempt = await t.app.services.attempts.start({
          kind: AttemptKind.Research,
          agent: SessionAgent.Researcher,
          title: 'Research',
          prompt: 'Find evidence',
          model,
          taskId: null,
          nodeId: null,
          projectId: project.id,
          roleId: null,
          directory: project.repoPath,
        });
        if (!attempt.opencodeSessionId) throw Error('Missing research session');
        ownerId = attempt.id;
        sessionId = attempt.opencodeSessionId;
        directory = attempt.directory;
      } else {
        const { body: c } = await t.call(createConversationOp, {});
        t.fake.promptAssistant = () => ({
          accepted: Promise.resolve(),
          started: Promise.resolve(),
          isRunning: async () => true,
          completed: done.promise,
        });
        expect(
          (
            await t.call(sendAssistantMessageOp, {
              id: c.id,
              text: 'Find evidence',
              context: { page: 'home', params: {} },
            })
          ).status,
        ).toBe(200);
        ownerId = c.id;
        const source = t.app.services.assistant.contextSource(c.id);
        if (!source.sessionId) throw Error('Missing assistant session');
        sessionId = source.sessionId;
        directory = source.directory;
      }
      const recallTool = kind === 'attempt' ? 'agent-workflow_recall' : 'agent-workflow-app_recall';
      expect(await scope(t, directory)).toMatchObject({ enabled: true, managed: true });
      expect(await scope(t, directory, sessionId)).toMatchObject({
        ownerId,
        kind,
        recallTool,
        permittedTools: expect.arrayContaining([recallTool]),
      });
      expect((await windowScope(t, t.dataDir, sessionId)).statusCode).toBeGreaterThanOrEqual(400);
      t.fake.replay([
        {
          type: OpencodeEventType.Tool,
          sessionId,
          messageId: 'msg_source',
          partId: 'prt_source',
          callId: 'call_read',
          tool: 'read',
          input: {},
          status: 'completed',
          output: 'first evidence',
        },
      ]);
      expect(
        (
          await callTool(mcp, 'recall', {
            [MCP_SESSION_ARG]: sessionId,
            messageId: 'msg_source',
            partId: 'prt_source',
            offset: 6,
            limit: 3,
          })
        ).body,
      ).toMatchObject({ content: 'evi', nextOffset: 9 });
      // 原生会话可保留升级前的工具规则。同一组后置规则决定能否投影和实际回查。
      const storedRules = await t.fake.sessionRules({ sessionId, directory });
      const allDenied = { permission: '*', pattern: '*', action: 'deny' } as const;
      const allowRecall = { permission: recallTool, pattern: '*', action: 'allow' } as const;
      await t.fake.setPermissions({ sessionId, directory, permission: [allowRecall, allDenied] });
      expect(await scope(t, directory, sessionId)).not.toHaveProperty('recallTool');
      expect(
        await callTool(mcp, 'recall', { [MCP_SESSION_ARG]: sessionId, messageId: 'msg_source', partId: 'prt_source' }),
      ).toMatchObject({ isError: true, body: { code: ErrorCode.McpToolNotAllowed } });
      await t.fake.setPermissions({ sessionId, directory, permission: [allDenied, allowRecall] });
      expect(await scope(t, directory, sessionId)).toHaveProperty('recallTool', recallTool);
      // 保留 recall 并不等于保留原始工具的访问权。
      expect(
        await callTool(mcp, 'recall', { [MCP_SESSION_ARG]: sessionId, messageId: 'msg_source', partId: 'prt_source' }),
      ).toMatchObject({ isError: true });
      await t.fake.setPermissions({ sessionId, directory, permission: storedRules });
      t.fake.promptDocument = async (input) => {
        expect(input.agent).toBe('aw-context-manager');
        expect(input.text).toContain('summary evidence');
        expect(input.text).not.toContain(recallTool);
        if (!input.signal) throw Error('Missing worker signal');
        worker.resolve({ sessionId: input.sessionId, signal: input.signal });
        return release.promise;
      };
      const history = ['first', 'msg_source', 'u2', 'a2', 'latest'].map((id, i) => ({
        info: {
          sessionID: sessionId,
          id,
          role: i % 2 ? 'assistant' : 'user',
          time: { completed: 1 },
          tokens: { input: 2, cache: { read: 0, write: 0 } },
        },
        parts: [
          {
            type: 'text',
            sessionID: sessionId,
            messageID: id,
            id: 'p' + id,
            text: 'summary evidence。'.repeat(i === 1 ? 200 : 1),
          },
        ],
      })) as unknown as Messages;
      t.fake.sessionMessages = async () => history;
      const report = handoffWindow(t, directory, sessionId, history, 2);
      const running = await Promise.race([
        worker.promise,
        report.then((r) => {
          throw new Error('Manager never started: ' + r.statusCode);
        }),
      ]);
      expect(running.signal.aborted).toBe(false);
      const closed = Promise.withResolvers<void>();
      const unsubscribe = t.fake.subscribe((e) => {
        if (e.type === OpencodeEventType.Deleted && e.sessionId === running.sessionId) closed.resolve();
      });
      const summaryText = '已核实首条材料，下一步复查剩余证据。';
      release.resolve(handoffReply(summaryText));
      expect((await report).json()).toMatchObject({ state: { through: 2, generation: 1 }, summaryText });
      await closed.promise;
      unsubscribe();
      await recordWindow(t, { sessionId, directory, messageId: 'latest' }, 200);
      if (kind === 'assistant') {
        const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === ownerId && !c.busy);
        done.resolve({ error: undefined });
        await idle;
      }
      const row = () =>
        db
          .prepare('SELECT task_id,attempt_id,conversation_id FROM context_summaries WHERE session_id=?')
          .get(sessionId);
      expect(row()).toEqual({
        task_id: null,
        attempt_id: kind === 'attempt' ? ownerId : null,
        conversation_id: kind === 'assistant' ? ownerId : null,
      });
      const detail =
        kind === 'attempt'
          ? await t.call(getAttemptContextOp, { id: ownerId })
          : await t.call(getAssistantContextOp, { id: ownerId });
      expect(detail.body).toMatchObject({
        managed: true,
        reconstructed: false,
        budget: { after: 8000, window: { generation: 1, covered: 2, delivery: 'sent' } },
        summary: { uptoMessageId: 'msg_source', summaryText },
      });
      if (kind === 'assistant') {
        expect((await t.call(deleteConversationOp, { id: ownerId })).status).toBe(204);
        expect(row()).toBeUndefined();
      } else {
        const attempts = t.app.services.attempts;
        await attempts.abort(ownerId);
        t.fake.enqueue(script().hang());
        const next = await attempts.dispatchObjectAttempt({
          purpose: SessionPurpose.Knowledge,
          previousId: ownerId,
          first: () => {
            throw new Error('Expected the research session to be reused');
          },
          followUp: () => ({ agent: SessionAgent.Researcher, system: undefined, prompt: 'Follow up' }),
        });
        expect(next.id).not.toBe(ownerId);
        expect(next.opencodeSessionId).toBe(sessionId);
        expect(await scope(t, directory, sessionId)).toMatchObject({
          ownerId: next.id,
          summary: { uptoMessageId: 'msg_source', summaryText },
        });
        const followUp = await t.call(getAttemptContextOp, { id: next.id });
        expect(followUp.body.summary).toEqual(detail.body.summary);
        expect(followUp.body.budget).toBeNull();
        await attempts.abort(next.id);
      }
    } finally {
      done.resolve({ error: undefined });
      release.resolve('released');
      await mcp.close();
      db.close();
      await t.close();
    }
  },
);

it('内部会话没有投影归属，Companion 共用项目目录时也直接透传', async () => {
  const t = await createTestApp();
  try {
    const { project } = await addProject(t);
    for (const [purpose, agent] of [
      ['Approval', OPENCODE_APPROVER_AGENT],
      ['Document', OPENCODE_DOCUMENT_AGENT],
      ['Image', OPENCODE_IMAGE_AGENT],
      ['Companion', OPENCODE_COMPANION_AGENT],
      ['ContextSummary', OPENCODE_DOCUMENT_AGENT],
      ['DatabaseInvestigation', OPENCODE_DATABASE_INVESTIGATOR_AGENT],
    ] as const) {
      const shared = purpose === 'Companion';
      const directory = shared ? project.repoPath : join(t.dataDir, purpose);
      const sessionId = await t.fake.createSession({ directory, title: purpose, agent, permission: [] });
      expect(await scope(t, directory)).toMatchObject({ enabled: true, managed: shared });
      expect(await scope(t, directory, sessionId)).toMatchObject({ epoch: 'internal', generation: 0 });
    }
  } finally {
    await t.close();
  }
});
