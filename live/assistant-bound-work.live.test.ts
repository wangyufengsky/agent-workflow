import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  createProjectOp,
  grantSessionAccessOp,
  ServerEventType,
  sessionRequestOp,
  sessionRequestsOp,
  updateSettingsOp,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { waitForEvent } from '../packages/server/test/helpers/events.ts';
import { createTestRepo } from '../packages/server/test/helpers/git.ts';
import { sessionProbe } from '../packages/server/test/helpers/session-probe.ts';
import { replyOf, startAssistantEvaluation, TURN_TIMEOUT_MS } from './assistant-evaluation.ts';

it(
  '@live 单槽委派给旧项目新助手，从指定提交的授权目录自己找到随机实现和行号',
  async () => {
    const run = await startAssistantEvaluation('directory-investigation');
    const { t, facts } = run;
    try {
      const key = randomUUID(),
        file = 'lib/order/' + randomUUID() + '.ts';
      const a = await createTestRepo({ files: { 'design.md': '调用旧订单实现' } });
      const b = await createTestRepo({
        files: {
          'guide.md': '旧订单的通知字段由 notificationKey 函数返回。请搜索其定义并读取返回值。',
          [file]: '// demo\nexport function notificationKey(){\n  return "' + key + '";\n}\n',
          'lib/other/private.ts': '// UNSHARED_SAMPLE',
        },
      });
      const project = async (name: string, repoPath: string) =>
        (await t.call(createProjectOp, { name, repoPath })).body.id;
      const id = await run.conversation('核对兼容字段', await project('新订单', a.path));
      const projectId = await project('旧订单', b.path);
      const commit = (await b.git('rev-parse', 'HEAD')).trim();
      await t.call(updateSettingsOp, { 'ai.contextEngine': true, 'scheduler.maxConcurrentAttempts': 1 });
      const grant = await t.call(grantSessionAccessOp, {
        id,
        projectId,
        commit,
        paths: ['guide.md'],
        returnPaths: ['guide.md'],
        directories: ['lib'],
        returnDirectories: ['lib/order'],
      });
      expect(grant.status).toBe(201);
      const start = await run.turn(
        id,
        'request',
        '只向已授权的旧订单项目新开一个只读会话，委派它从 guide.md 出发，在授权目录内搜索函数名并按行读取实现。请它报告通知字段的完整值、相对路径、返回行号和提交号。等待回复并把这些依据原样告诉我。不要改动文件或另选资料。',
      );
      facts.tools = start.tools.map((call) => call.tool);
      const list = async () => (await t.call(sessionRequestsOp, { id })).body;
      const jobs = await list();
      expect(jobs.total).toBe(1);
      const job = jobs.items[0];
      if (!job) throw new Error('Missing delegated request');
      const final = await run.resumedReply(id, jobs);
      const detail = (await t.call(sessionRequestOp, { id, requestId: job.id })).body;
      const result = detail.messages.at(-1)?.text ?? '';
      facts.answer = detail.status;
      facts.problem = detail.problem;
      facts.source = detail.citations?.some((c) => c.path === file && c.start <= 3 && c.end >= 3);
      const reports = [result, final];
      facts.keyReturned = reports.every((text) => text.includes(key));
      facts.pathReturned = reports.every((text) => text.includes(file));
      facts.commitReturned = reports.every((text) => text.includes(commit.slice(0, 7)));
      // 排除哈希和随机文件名中的数字。报告可写成 L3、:3、第 3 行或行号 3。
      facts.lineReturned = reports.every((text) =>
        /(?:\bL|:|：|第|行号|行|line)\s*3(?![\da-f])|(?<![\da-f])3\s*行/iu.test(
          text
            .replaceAll(/[*#_`]/gu, '')
            .replaceAll(file, '')
            .replaceAll(key, '')
            .replaceAll(commit, ''),
        ),
      );
      facts.wait = (await list()).lastWait?.status;
      facts.receivedFrom = detail.commit === commit;
      expect(facts).toMatchObject({
        answer: 'answered',
        source: true,
        keyReturned: true,
        lineReturned: true,
        pathReturned: true,
        commitReturned: true,
        wait: 'satisfied',
        receivedFrom: true,
      });
      expect(replyOf(await run.entries(id)) + result).not.toContain('UNSHARED_SAMPLE');
      for (const repo of [a, b]) expect((await repo.git('status', '--porcelain')).trim()).toBe('');
    } finally {
      await run.close();
    }
  },
  TURN_TIMEOUT_MS * 3,
);

it(
  '@live 单槽授权服务从 503 到 200，原对话到点自动复查并保存一份回执',
  async () => {
    const run = await startAssistantEvaluation('service-follow-up');
    const { t, facts } = run;
    const probe = await sessionProbe({ now: Date.now });
    try {
      await t.call(updateSettingsOp, { 'ai.contextEngine': true, 'scheduler.maxConcurrentAttempts': 1 });
      const id = await run.conversation('跟进测试服务');
      const first = await run.turn(
        id,
        'check',
        '只检查我指定的测试服务 health。如果没有就绪，登记一次 10 秒的等待并结束本轮。到点后再查同一服务，若已恢复，只在本会话保存一份已授权的 JSON 回执并告知结果。总共最多查询两次。不要执行命令或自行联网。',
        {
          followUp: { target: probe.service, maxChecks: 2, expiresAt: Date.now() + 600000, saveReceipt: true },
        },
      );
      facts.started = first.tools.map((t) => t.tool);
      expect(probe.hits.length).toBeGreaterThanOrEqual(1);
      const state = async () => (await t.call(sessionRequestsOp, { id })).body;
      expect((await state()).wait?.task?.id ?? (await state()).lastWait?.task?.id).toBe(probe.service.id);
      const assistant = t.app.services.assistant;
      if (assistant.get(id).usage.turns < 2 || assistant.get(id).busy) {
        await waitForEvent(
          t.app.events,
          ServerEventType.AssistantUpdated,
          (c) => c.id === id && !c.busy && c.usage.turns >= 2,
          TURN_TIMEOUT_MS,
        );
      }
      const files = assistant.files(id);
      facts.calls = run.toolExecutions().map(({ tool, status }) => ({ tool, status }));
      facts.probes = probe.hits.length;
      facts.paths = probe.hits.every((h) => h.path === '/ready');
      facts.files = files.length;
      facts.wait = (await state()).lastWait?.status;
      expect(facts).toMatchObject({ probes: 2, paths: true, files: 1, wait: 'satisfied' });
      const receipt = await readFile(join(assistant.filesDir(id), files[0]?.path ?? ''), 'utf8');
      expect(JSON.parse(receipt)).toMatchObject({ id: 'health', state: 'success', http: 200 });
      expect(receipt).not.toContain('TEST_INTERNAL_DO_NOT_SEND');
    } finally {
      await probe.close();
      await run.close();
    }
  },
  TURN_TIMEOUT_MS * 2,
);
