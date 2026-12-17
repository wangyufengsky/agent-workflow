import { randomUUID } from 'node:crypto';
import {
  changeSessionRuleOp,
  confirmAssistantCallOp,
  createProjectOp,
  listConfirmationsOp,
  ServerEventType,
  sessionRulesOp,
  updateSettingsOp,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { waitForEvent } from '../packages/server/test/helpers/events.ts';
import { createTestRepo } from '../packages/server/test/helpers/git.ts';
import { startAssistantEvaluation, TURN_TIMEOUT_MS } from './assistant-evaluation.ts';

it(
  '@live 由会话提出检查，授权后手动试跑用真实状态停止',
  async () => {
    const run = await startAssistantEvaluation('check-after');
    const { t, facts } = run;
    try {
      const repo = await createTestRepo({ files: { 'status.txt': 'sample' } });
      const commit = (await repo.git('rev-parse', 'HEAD')).trim();
      const project = (await t.call(createProjectOp, { name: '状态跟踪', repoPath: repo.path })).body;
      await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1 });
      const id = await run.conversation('工作区检查', project.id);
      const turn = await run.turn(
        id,
        'request',
        '请在当前对话创建独立的每小时定时检查，检查本项目 Git 工作区是否干净。仅变化时通知，一旦干净就报告实际提交号并停止。只创建一个计划让我确认，不要现在检查，不改代码，不执行命令，不建工作流。如果不支持请直接说明。',
      );
      facts.tools = turn.tools.map((x) => x.tool);
      const list = async () => (await t.call(sessionRulesOp, { id })).body.items;
      const idle = async () => {
        if (t.app.services.assistant.get(id).busy)
          await waitForEvent(
            t.app.events,
            ServerEventType.AssistantUpdated,
            (c) => c.id === id && !c.busy,
            TURN_TIMEOUT_MS,
          );
      };
      const approvals = (await t.call(listConfirmationsOp, { id })).body.items.filter((c) => c.status === 'pending');
      expect(approvals).toHaveLength(1);
      const [approval] = approvals;
      if (!approval) throw new Error('Missing proposal');
      expect(approval.operationId).toBe(changeSessionRuleOp.id);
      expect(await list()).toHaveLength(0);
      expect((await t.call(confirmAssistantCallOp, { id: approval.id })).body.result?.ok).toBe(true);
      await idle();
      const [rule] = await list();
      if (!rule) throw new Error('Missing rule');
      expect(rule.spec).toMatchObject({ frequency: { kind: 'interval', minutes: 60 }, changesOnly: true });
      expect(rule.spec).toMatchObject({ local: 'git', stopWhen: 'clean' });
      expect(
        (
          await t.call(changeSessionRuleOp, {
            id,
            action: 'run',
            ruleId: rule.id,
            revision: rule.revision,
            clientKey: randomUUID(),
          })
        ).status,
      ).toBe(200);
      await idle();
      const [end] = await list();
      facts.ended = end?.status;
      facts.disposition = end?.latest?.status;
      facts.tokens = end?.latest?.tokens;
      facts.commitInReport = JSON.stringify(end?.latest?.report ?? null).includes(commit.slice(0, 7));
      expect(facts).toMatchObject({ ended: 'ended', disposition: 'satisfied', commitInReport: true });
      expect(end?.used).toBe(0);
      expect(end?.latest?.observation).toMatchObject({ commit, clean: true });
      expect((await repo.git('status', '--porcelain')).trim()).toBe('');
    } finally {
      await run.close();
    }
  },
  TURN_TIMEOUT_MS * 3,
);
