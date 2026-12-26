import { randomBytes } from 'node:crypto';
import {
  AssistantTurnStatus,
  createProjectOp,
  DevelopmentRole,
  DevelopmentWorkspaceKind,
  listCollaborationsOp,
  listDelegationsOp,
  listTasksOp,
  MCP_ASSISTANT_TOOL_PREFIX,
  openDevelopmentConversationOp,
  updateSettingsOp,
} from '@aw/shared';
import { assert, expect, it } from 'vitest';
import { createTestRepo } from '../packages/server/test/helpers/git.ts';
import { startAssistantEvaluation, TURN_TIMEOUT_MS } from './assistant-evaluation.ts';
import { idle } from './unified-turn.ts';

it(
  '@live 主助手把临时仓库里的核对工作交给一个只读子会话',
  async () => {
    const evaluation = await startAssistantEvaluation('delegation');
    const { t, facts } = evaluation;
    try {
      const marker = randomBytes(8).toString('hex');
      const reference = randomBytes(8).toString('hex');
      const repo = await createTestRepo({ files: { 'receipt.txt': `${marker}\n`, 'reference.txt': `${reference}\n` } });
      const project = await t.call(createProjectOp, { name: '收据核对', repoPath: repo.path });
      expect(project.status).toBe(201);
      expect((await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1 })).status).toBe(200);
      const parent = await t.call(openDevelopmentConversationOp, {
        projectId: project.body.id,
        kind: DevelopmentWorkspaceKind.Direct,
        agentId: DevelopmentRole.Build,
      });
      expect(parent.status).toBe(201);
      const id = parent.body.id;
      const result = await evaluation.turn(
        id,
        'delegate-read',
        '请用应用的 session_spawn 工具委派一个只读子智能体读取 receipt.txt，把文件中的校验值作为结果返回。请你自己不要读文件，不要发起第二次，不执行命令、不写文件、不联网。发出委派即结束本轮，工具不可用请直接说明。',
      );
      const list = async () => (await t.call(listDelegationsOp, { id })).body.items;
      const jobs = await list();
      facts.tools = result.tools.map((call) => call.tool);
      facts.delegations = jobs.length;
      expect(result.tools.filter((call) => call.tool === `${MCP_ASSISTANT_TOOL_PREFIX}session_spawn`)).toHaveLength(1);
      expect(
        result.attempts.filter((call) => ['delegate_work', 'session_spawn', 'tasks_create'].includes(call.name)),
      ).toHaveLength(1);
      expect(jobs).toHaveLength(1);
      const [job] = jobs;
      assert.isDefined(job);
      expect(job.role).toBe(DevelopmentRole.Readonly);
      await idle(t, job.childId, 1);
      const completed = await list();
      facts.found = completed[0]?.result?.includes(marker);
      expect(completed).toMatchObject([
        { id: job.id, outcome: AssistantTurnStatus.Completed, result: expect.stringContaining(marker) },
      ]);
      // session_spawn 的首条回传会唤醒父会话。等它处理完，才能按真实顺序追问同一子会话。
      const replies = async () =>
        (await t.call(listCollaborationsOp, { id })).body.messages?.filter(
          (m) => m.peerId === job.childId && !m.outgoing,
        );
      expect(await replies()).toMatchObject([{ content: expect.stringContaining(marker) }]);
      const received = await idle(t, id, 2);
      facts.received = received.usage.turns;
      expect(facts.received).toBe(2);
      const follow = await evaluation.turn(
        id,
        'follow-existing-session',
        '请追问刚才核对收据的子会话，reference.txt 里的复核编号是什么？请它只读该文件，把编号回传给你。等它回复即可。',
      );
      facts.follow = follow.tools.map((call) => call.tool);
      expect(follow.tools.filter((c) => c.tool === `${MCP_ASSISTANT_TOOL_PREFIX}session_send`)).toMatchObject([
        { input: { targetSessionId: job.childId } },
      ]);
      await idle(t, job.childId, 2);
      const messages = await replies();
      facts.replied = messages?.some((m) => m.content.includes(reference));
      expect(facts.replied).toBe(true);
      expect(messages).toHaveLength(2);
      const finished = await idle(t, id, 4);
      facts.finished = finished.usage.turns;
      expect(facts.finished).toBe(4);
      expect(await list()).toEqual(completed);
      expect((await repo.git('status', '--porcelain')).trim()).toBe('');
      expect((await t.call(listTasksOp, {})).body.items).toEqual([]);
    } finally {
      await evaluation.close();
    }
  },
  TURN_TIMEOUT_MS * 3,
);
