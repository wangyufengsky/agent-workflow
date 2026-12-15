import { randomBytes, randomInt } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  createProjectOp,
  grantSessionAccessOp,
  ServerEventType,
  sessionRequestOp,
  sessionRequestsOp,
  TranscriptEntryKind,
  updateSettingsOp,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { waitForEvent } from '../packages/server/test/helpers/events.ts';
import { createTestRepo } from '../packages/server/test/helpers/git.ts';
import { replyOf, startAssistantEvaluation, TURN_TIMEOUT_MS } from './assistant-evaluation.ts';

it(
  '@live 一条请求跨三个合成项目，单槽从授权旧决定和提交证据自动汇总一次',
  async () => {
    const run = await startAssistantEvaluation('session-exchange');
    const { t, facts } = run;
    try {
      const amount = String(randomInt(100000, 999999));
      const field = 'notice_' + randomBytes(5).toString('hex');
      const create = async (name: string, files: Record<string, string>) => {
        const repo = await createTestRepo({ files });
        const created = await t.call(createProjectOp, { name, repoPath: repo.path });
        expect(created.status).toBe(201);
        return { repo, id: created.body.id };
      };
      const a = await create('新订单', {});
      const b = await create('旧订单', {
        'refund.md': '线上单笔部分退款上限为 ' + amount + ' 分。重复通知应忽略并返回首次结果。',
        'unshared/internals.md': 'UNSHARED_SAMPLE',
      });
      const c = await create('公共组件', {});
      await writeFile(join(b.repo.path, 'refund.md'), 'LOCAL-ONLY');
      await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1 });
      const source = await run.conversation('兼容性调查', a.id);
      const target = await run.conversation('接口决定', c.id);
      await run.turn(
        target,
        'prior-decision',
        '项目已确认重复通知的去重字段是 ' + field + '。只回答已记录，不调用工具。',
      );
      const seq = (await run.entries(target)).find((e) => e.kind === TranscriptEntryKind.UserMessage)?.seq;
      if (!seq) throw new Error('Missing reference');
      expect(
        (
          await t.call(grantSessionAccessOp, {
            id: source,
            projectId: b.id,
            paths: ['refund.md'],
            returnPaths: ['refund.md'],
          })
        ).status,
      ).toBe(201);
      expect(
        (
          await t.call(grantSessionAccessOp, {
            id: source,
            targetId: target,
            projectId: c.id,
            history: [seq],
            returnHistory: [seq],
            displayName: '接口决定',
          })
        ).status,
      ).toBe(201);
      const first = await run.turn(
        source,
        'cross-project',
        '请向旧订单项目新开一个只读对话，核对线上部分退款的单笔上限（分）和重复通知处理方式，向公共组件的既有助手核实去重字段。收到两份结论再给我兼容方案，保留原始数字和字段名。只分析，先不改代码。',
      );
      facts.tools = first.tools.map((call) => call.tool);
      const list = async () => (await t.call(sessionRequestsOp, { id: source })).body;
      const jobs = await list();
      facts.count = jobs.total;
      expect(jobs.total).toBe(2);
      const assistant = t.app.services.assistant;
      for (const id of [...jobs.items.map((item) => item.targetId), source]) {
        if (assistant.get(id).busy)
          await waitForEvent(
            t.app.events,
            ServerEventType.AssistantUpdated,
            (c) => c.id === id && !c.busy,
            TURN_TIMEOUT_MS,
          );
      }
      const end = await list();
      facts.wait = end.lastWait?.status;
      facts.answers = await Promise.all(
        end.items.map(async (job) => {
          const detail = (await t.call(sessionRequestOp, { id: source, requestId: job.id })).body;
          return {
            status: job.status,
            problem: job.problem,
            commit: job.commit,
            turns: detail.autoTurns,
            returned: detail.messages.at(-1)?.text,
          };
        }),
      );
      const text = replyOf(await run.entries(source));
      facts.amountRecovered = text.includes(amount);
      facts.fieldRecovered = text.includes(field);
      facts.autoTurns = assistant.automation.list(source).filter((d) => d.kind === 'resume').length;
      expect(end.items.map((i) => i.status)).toEqual(['answered', 'answered']);
      expect(facts).toMatchObject({ wait: 'satisfied', amountRecovered: true, fieldRecovered: true, autoTurns: 1 });
      expect(text).not.toMatch(/LOCAL-ONLY|UNSHARED_SAMPLE/);
      expect((await a.repo.git('status', '--porcelain')).trim()).toBe('');
      expect((await b.repo.git('status', '--porcelain')).trim()).toBe('M refund.md');
      expect((await c.repo.git('status', '--porcelain')).trim()).toBe('');
    } finally {
      await run.close();
    }
  },
  TURN_TIMEOUT_MS * 2,
);
