import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  AttemptKind,
  contextToolSizesSchema,
  createConversationOp,
  deleteConversationOp,
  ErrorCode,
  getAssistantContextOp,
  getAttemptContextOp,
  listMcpToolsOp,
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
import { expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { callTool, connectMcp } from '../../../test/helpers/mcp.ts';
import { addProject } from '../../../test/helpers/tasks.ts';
import { DATABASE_FILE } from '../../core/db/database.ts';
import { SessionPurpose } from './opencode.dispatch.ts';
import { OpencodeEventType } from './opencode.events.ts';

const model = 'opencode/fake-model';
const budget = {
  before: 1600,
  after: 800,
  limit: 1000,
  model,
  systemTokens: 100,
  toolTokens: 100,
  dialogueTokens: 200,
  toolOutputTokens: 400,
  summaryTokens: 0,
  mediaTokens: 0,
  externalTokens: 0,
  outputReserve: 100,
  bytesPerToken: 3,
  calibrated: false,
  cacheRead: 0,
  overBudgetWarning: false,
  receipt: {
    sent: ['latest'],
    folded: ['prt_source'],
    protected: ['latest'],
    summarized: [],
    anchor: null,
    summaryText: null,
  },
};
function scope(t: TestApp, directory: string, sessionId?: string, selected?: string) {
  return t.app.server
    .inject({
      url: '/internal/context/scope',
      query: { directory, ...(sessionId && { sessionId }), ...(selected && { model: selected }) },
      headers: { authorization: `Bearer ${t.app.mcpToken}` },
    })
    .then((r) => r.json());
}
it.each(['attempt', 'assistant'] as const)(
  '%s 在自己的物理会话回查原文，发布摘要后抽屉仍读取同一归属',
  async (kind) => {
    const t = await createTestApp();
    const db = new DatabaseSync(join(t.dataDir, DATABASE_FILE), { readOnly: true });
    const done = Promise.withResolvers<{ error: undefined }>();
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
      expect(await scope(t, directory)).toEqual({ enabled: true, managed: true });
      const current = await scope(t, directory, sessionId);
      expect(current).toMatchObject({
        enabled: true,
        ownerId,
        kind,
        recallTool,
        toolBytes: expect.any(Number),
        toolCount: expect.any(Number),
        wrapperBytes: expect.any(Number),
      });
      if (kind === 'attempt') {
        const {
          body: { items },
        } = await t.call(listMcpToolsOp, {});
        const permitted = items.filter((tool) => tool.allowedKinds.includes(AttemptKind.Research));
        expect(current.toolCount).toBe(permitted.length);
        expect(current.toolBytes).toBe(
          Buffer.byteLength(
            JSON.stringify(permitted.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))),
          ),
        );
      }
      expect(current.wrapperBytes).toBeGreaterThan(0);
      expect(await scope(t, t.dataDir, sessionId)).toMatchObject({ enabled: false, ownerId: null });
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
      await t.fake.setPermissions({ sessionId, directory, permission: storedRules });
      t.fake.sessionMessages = async () => [
        {
          info: {
            id: 'msg_source',
            sessionID: sessionId,
            role: 'assistant',
            agent: 'build',
            mode: 'build',
            parentID: 'u',
            modelID: 'fake-model',
            providerID: 'opencode',
            path: { cwd: directory, root: directory },
            time: { created: 0, completed: 1 },
            cost: 0,
            tokens: { input: 12, output: 3, reasoning: 0, cache: { read: 0, write: 0 } },
          },
          parts: [
            {
              type: 'tool',
              id: 'prt_source',
              sessionID: sessionId,
              messageID: 'msg_source',
              tool: 'read',
              callID: 'call_read',
              state: {
                status: 'completed',
                title: 'read',
                metadata: {},
                input: {},
                output: 'first evidence',
                time: { start: 0, end: 1 },
              },
            },
          ],
        },
        {
          info: {
            id: 'latest',
            sessionID: sessionId,
            role: 'user',
            agent: 'build',
            time: { created: 2 },
            model: { providerID: 'opencode', modelID: 'fake-model' },
          },
          parts: [{ id: 'p', type: 'text', sessionID: sessionId, messageID: 'latest', text: 'Next request' }],
        },
      ];
      t.fake.promptDocument = async (input) => {
        expect(input.system).toContain('## Constraints & Rules');
        expect(input.text).toContain('first evidence');
        expect(input.directory).not.toBe(directory);
        expect(input.signal?.aborted).toBe(false);
        return 'summary evidence';
      };
      const headers = { authorization: `Bearer ${t.app.mcpToken}` };
      const inspect = () =>
        kind === 'attempt'
          ? t.call(getAttemptContextOp, { id: ownerId })
          : t.call(getAssistantContextOp, { id: ownerId });
      expect((await inspect()).body).toMatchObject({ reconstructed: true, measuredInput: 12, budget: null });
      const previous = await scope(t, directory, sessionId, model);
      expect(previous).not.toHaveProperty('lastToolInput');
      const toolSizes = contextToolSizesSchema.parse(previous);
      const sent = await t.app.server.inject({
        method: 'POST',
        url: '/internal/context/budget',
        headers,
        payload: { ...budget, ownerId, sessionId, directory, toolSizes },
      });
      expect(sent.json()).toEqual({ blocked: false });
      const matching = () => scope(t, directory, sessionId, model);
      expect(await matching()).toHaveProperty('lastToolInput', 'latest');
      expect(await scope(t, directory, sessionId, 'opencode/other')).not.toHaveProperty('lastToolInput');
      await t.fake.setPermissions({ sessionId, directory, permission: [allDenied] });
      expect(await matching()).not.toHaveProperty('lastToolInput');
      expect((await inspect()).body).toMatchObject({ measuredInput: 12, toolSizes, budget: { after: 800 } });
      await t.fake.setPermissions({ sessionId, directory, permission: storedRules });
      expect(await matching()).toHaveProperty('lastToolInput', 'latest');
      const compact = await t.app.server.inject({
        method: 'POST',
        url: '/internal/context/compact',
        headers,
        payload: { ownerId, sessionId, directory, model },
      });
      expect(compact.json()).toMatchObject({ boundaryMessageId: 'msg_source', summaryText: 'summary evidence' });
      expect(await matching()).not.toHaveProperty('lastToolInput');
      const report = await t.app.server.inject({
        method: 'POST',
        url: '/internal/context/budget',
        headers,
        payload: { ...budget, ownerId, sessionId, directory },
      });
      expect(report.json()).toEqual({ blocked: false });
      if (kind === 'assistant') {
        const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === ownerId && !c.busy);
        done.resolve({ error: undefined });
        await idle;
      }
      const row = () =>
        db.prepare('SELECT task_id,conversation_id FROM context_compactions WHERE session_id=?').get(sessionId);
      expect(row()).toEqual({
        task_id: null,
        conversation_id: kind === 'assistant' ? ownerId : null,
      });
      const detail = await inspect();
      expect(detail.body).toMatchObject({
        managed: true,
        reconstructed: false,
        budget: { after: 800 },
        summary: { summaryText: 'summary evidence' },
      });
      // 旧回执只有总数，查询历史不能混入今天的定义。
      expect(detail.body.toolSizes).toBeUndefined();
      expect(detail.body.historyParts.tools).toBe(budget.toolTokens + budget.externalTokens);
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
        expect(await scope(t, directory, sessionId)).toMatchObject({ ownerId: next.id, compaction: compact.json() });
        const followUp = await t.call(getAttemptContextOp, { id: next.id });
        expect(followUp.body.summary).toEqual(detail.body.summary);
        expect(followUp.body.budget).toBeNull();
        await attempts.abort(next.id);
      }
    } finally {
      done.resolve({ error: undefined });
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
      expect(await scope(t, directory)).toEqual({ enabled: shared, managed: shared });
      expect(await scope(t, directory, sessionId)).toEqual({ enabled: false, ownerId: null });
    }
  } finally {
    await t.close();
  }
});
