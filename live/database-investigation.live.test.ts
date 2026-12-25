import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  createConversationOp,
  createDbConnectionOp,
  type DatabaseInvestigation,
  databaseInvestigationSchema,
  listDatabaseInvestigationsOp,
  MCP_ASSISTANT_TOOL_PREFIX,
  McpToolName,
  ServerEventType,
  sendAssistantMessageOp,
  setProjectDbConnectionsOp,
  type TranscriptPage,
  updateSettingsOp,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { visibleAssistantMessages } from '../packages/server/src/modules/assistant/assistant.recovery-context.ts';
import { createTestApp } from '../packages/server/test/helpers/app.ts';
import { testCipher } from '../packages/server/test/helpers/cipher.ts';
import { startMysql } from '../packages/server/test/helpers/db-containers.ts';
import { waitForEvent } from '../packages/server/test/helpers/events.ts';
import { TEST_MODEL } from '../packages/server/test/helpers/model.ts';
import { addProject } from '../packages/server/test/helpers/tasks.ts';
import { toolCalls, toolResults } from './assistant-evaluation.ts';
import { verifiedReply } from './unified-turn.ts';

it('@live 项目助手在单槽下委派实际查询，追问沿用调查', async () => {
  const db = await startMysql();
  try {
    await db.exec(
      'CREATE TABLE sales (city VARCHAR(40), amount INT); INSERT INTO sales VALUES ("上海",35),("上海",47),("成都",13)',
    );
    const t = await createTestApp({ realOpencode: true, cipher: testCipher });
    const ledger = new DatabaseSync(join(t.dataDir, 'app.db'), { readOnly: true });
    try {
      await t.app.start(t.port);
      await t.call(updateSettingsOp, {
        'ai.defaultModel': TEST_MODEL,
        'scheduler.maxConcurrentAttempts': 1,
      });
      const { project } = await addProject(t);
      const { body: source } = await t.call(createDbConnectionOp, {
        type: 'mysql',
        name: 'sales-fixture',
        host: db.host,
        port: db.port,
        username: db.username,
        password: db.password,
        tlsMode: 'off',
      });
      await t.call(setProjectDbConnectionsOp, { id: project.id, connectionIds: [source.id] });
      const { body: conversation } = await t.call(createConversationOp, { projectId: project.id });
      const tool = MCP_ASSISTANT_TOOL_PREFIX + McpToolName.InvestigateDatabase;
      async function send(text: string) {
        const idle = waitForEvent(
          t.app.events,
          ServerEventType.AssistantUpdated,
          (c) => c.id === conversation.id && !c.busy && c.usage.latest?.source === 'user',
          180_000,
        );
        expect(
          (
            await t.call(sendAssistantMessageOp, {
              id: conversation.id,
              text,
              context: { page: 'project', params: { projectId: project.id } },
            })
          ).status,
        ).toBe(200);
        await idle;
      }
      async function ask(text: string, total: number, previous?: DatabaseInvestigation) {
        const { entries } = await verifiedReply(t, ledger, conversation.id, 'user', () => send(text));
        const calls = toolCalls(entries).filter((call) => call.tool === tool);
        expect(calls).toHaveLength(1);
        expect(calls[0]?.input.investigation_id).toBe(previous?.investigationId);
        const { items } = (await t.call(listDatabaseInvestigationsOp, { kind: 'assistant', id: conversation.id })).body;
        expect(items).toHaveLength(1);
        const [current] = items;
        const turn = current?.turns.at(-1);
        if (!current || !turn) throw new Error('Missing database investigation turn');
        // 证据 UUID 也可能碰巧含有这些数字，允许金额带小数末尾的零。
        const amount = new RegExp(String.raw`(?<![\w.-])${total}(?:\.0+)?(?!\w|\.\d)`);
        expect(current.status).toBe('completed');
        expect(current.answer).toMatch(amount);
        expect(turn).toMatchObject({ status: 'completed', answer: current.answer });
        // 首轮汇总也可能包含成都金额。只认本轮可见答复和本轮新取得的查询证据。
        expect(visibleAssistantMessages(entries).at(-1)?.text).toMatch(amount);
        const fresh = current.evidence.filter(
          (e) => turn.evidenceIds.includes(e.id) && !previous?.evidence.some((old) => old.id === e.id),
        );
        expect(fresh).toContainEqual(
          expect.objectContaining({ kind: 'query', database: db.database, sql: expect.stringMatching(/\bsales\b/i) }),
        );
        return current;
      }
      const first = await ask(
        '请委托数据库分析员调查项目关联的 sales-fixture。该连接未指定初始库，请先列库，再用 database 参数指定业务库查 sales 的结构，然后查每个城市的销售总额，告诉我上海的总额和依据。',
        82,
      );
      expect(first.turns).toHaveLength(1);
      const next = await ask('请同一位数据库分析员继续刚才的调查，对成都也核实一次，告诉我总额。', 13, first);
      expect(next.investigationId).toBe(first.investigationId);
      expect(next.turns).toHaveLength(2);
      expect(next.turns[0]).toEqual(first.turns[0]);
      const transcript: TranscriptPage = (
        await t.request({
          method: 'GET',
          url: `/assistant/conversations/${conversation.id}/transcript`,
        })
      ).json();
      const results = toolResults(transcript.entries).filter((item) => item.tool === tool);
      expect(results).toHaveLength(2);
      const evidence = results.map((result) => {
        if (result.status !== 'completed' || !result.output) throw new Error('Missing successful database receipt');
        return databaseInvestigationSchema.parse(JSON.parse(result.output));
      });
      expect(evidence).toEqual([first, next]);
    } finally {
      ledger.close();
      await t.close();
    }
  } finally {
    await db.stop();
  }
}, 420_000);
