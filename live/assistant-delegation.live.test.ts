import { randomBytes } from 'node:crypto';
import {
  AssistantTurnStatus,
  createProjectOp,
  DevelopmentRole,
  DevelopmentWorkspaceKind,
  listDelegationsOp,
  MCP_ASSISTANT_TOOL_PREFIX,
  openDevelopmentConversationOp,
  ServerEventType,
  updateSettingsOp,
} from '@aw/shared';
import { assert, expect, it } from 'vitest';
import { waitForEvent } from '../packages/server/test/helpers/events.ts';
import { createTestRepo } from '../packages/server/test/helpers/git.ts';
import { startAssistantEvaluation, TURN_TIMEOUT_MS } from './assistant-evaluation.ts';

it(
  '@live 主助手把临时仓库里的核对工作交给一个只读子会话',
  async () => {
    const evaluation = await startAssistantEvaluation('delegation');
    const { t, facts } = evaluation;
    try {
      const marker = randomBytes(8).toString('hex');
      const repo = await createTestRepo({ files: { 'receipt.txt': `${marker}\n` } });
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
        '请用应用的 delegate_work 工具委派一个只读子智能体读取 receipt.txt，把文件中的校验值作为结果返回。请你自己不要读文件，不要发起第二次，不执行命令、不写文件、不联网。发出委派即结束本轮，工具不可用请直接说明。',
      );
      const list = async () => (await t.call(listDelegationsOp, { id })).body.items;
      const jobs = await list();
      facts.tools = result.tools.map((call) => call.tool);
      facts.delegations = jobs.length;
      expect(result.tools.filter((call) => call.tool === `${MCP_ASSISTANT_TOOL_PREFIX}delegate_work`)).toHaveLength(1);
      expect(jobs).toHaveLength(1);
      const [job] = jobs;
      assert.isDefined(job);
      expect(job.role).toBe(DevelopmentRole.Readonly);
      if (t.app.services.assistant.get(job.childId).busy) {
        await waitForEvent(
          t.app.events,
          ServerEventType.AssistantUpdated,
          (c) => c.id === job.childId && !c.busy,
          TURN_TIMEOUT_MS,
        );
      }
      const completed = await list();
      facts.found = completed[0]?.result?.includes(marker);
      expect(completed).toMatchObject([
        { id: job.id, outcome: AssistantTurnStatus.Completed, result: expect.stringContaining(marker) },
      ]);
      const assistant = t.app.services.assistant;
      if (assistant.get(id).busy)
        await waitForEvent(
          t.app.events,
          ServerEventType.AssistantUpdated,
          (c) => c.id === id && !c.busy,
          TURN_TIMEOUT_MS,
        );
      facts.automaticReturn = JSON.stringify(assistant.transcript(id, 0).entries).includes(marker);
      expect(facts.automaticReturn).toBe(true);
      expect(assistant.get(id).usage.latest).toMatchObject({ source: 'app', status: AssistantTurnStatus.Completed });
      expect((await repo.git('status', '--porcelain')).trim()).toBe('');
    } finally {
      await evaluation.close();
    }
  },
  TURN_TIMEOUT_MS,
);
