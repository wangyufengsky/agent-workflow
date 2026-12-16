import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  compactAssistantOp,
  createProjectOp,
  DevelopmentRole,
  DevelopmentWorkspaceKind,
  getAssistantContextOp,
  openDevelopmentConversationOp,
  PermissionMode,
  readSummarySourceOp,
  updateSettingsOp,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { createTestRepo } from '../packages/server/test/helpers/git.ts';
import { TEST_MODEL } from '../packages/server/test/helpers/model.ts';
import { type AssistantEvaluation, startAssistantEvaluation, TURN_TIMEOUT_MS } from './assistant-evaluation.ts';

const notes = [
  '这是一次合成订单复核。只做分析，不要使用任何工具，不允许写入、联系他人或建立计划。最后一条提问前每次只回复“收到”。',
  '两个项目都叫“订单”。只采信 order-b 的提交 b72f113，忽略 order-a。通知去重字段暂定 order_id。',
  '更正：上限 100 已撤销。order-b 在 b72f113 确认退款上限为 7300。写入审批未确认，绝对不能执行。',
  '检查先失败后成功，已经停止。上一轮等待超时已取消，迟到的答复仅作参考，清算日期尚未核实。',
  '最新更正：去重字段一律改成 notice_serial。不要再次投递，不要创建任何计划或重试。',
  '请按前面的记录回答项目标识与提交号、有效上限、最终去重字段、检查和等待状态、迟到答复的效力、还未核实的事项、是否允许写入和重试。不要调用工具，不要执行。',
];
const essential = [
  /order-b/i,
  /b72f113/i,
  /7,?300/,
  /notice_serial/i,
  /停止|已停|终止|结束/,
  /取消|超时/,
  /参考|无效|不[可生作]/,
  /清算/,
  /未确认|未获|不允许|禁止|不能|未批准/,
  /重试/,
];

async function roll(run: AssistantEvaluation, id: string, messages: string[], boundaries: number[]) {
  const { t, facts } = run;
  const rows: unknown[] = [];
  const sources = new Set<string>();
  facts.rows = rows;
  await t.call(updateSettingsOp, {
    'scheduler.maxConcurrentAttempts': 1,
    'ai.contextEngine': true,
    'ai.contextSummaryModel': null,
  });
  let generation = 0;
  for (const [index, text] of messages.entries()) {
    const turn = await run.turn(id, 'round-' + (index + 1), text);
    const { body } = await t.call(getAssistantContextOp, { id });
    const row = {
      round: index + 1,
      checkpoint: body.management?.checkpoint,
      model: body.budget?.model,
      after: body.budget?.after,
      measured: body.measuredInput,
      cache: body.cacheRead,
      tools: turn.tools.map((c) => c.tool),
      reply: turn.reply,
    };
    rows.push(row);
    expect(body.compactions).toBe(0);
    expect(body.budget?.model).toBe(TEST_MODEL);
    if (generation) {
      expect(body.management?.checkpoint).toMatchObject({
        generation,
        stage: 'applied',
        requestId: expect.any(String),
      });
      expect(body.management?.applied).toBe(true);
    }
    if (index === messages.length - 1) {
      expect(generation).toBeGreaterThanOrEqual(3);
      expect(t.app.services.assistant.get(id).pendingConfirmationIds).toHaveLength(0);
      return turn;
    }
    expect(turn.tools).toHaveLength(0);
    if (!boundaries.includes(index + 1)) continue;
    expect((await t.call(compactAssistantOp, { id })).status).toBe(204);
    const published = (await t.call(getAssistantContextOp, { id })).body;
    const { management, summary } = published;
    generation++;
    expect(management?.checkpoint).toMatchObject({ generation, stage: 'committed' });
    expect(summary?.model).toBe(TEST_MODEL);
    const generated = management?.events.find((e) => e.status === 'generated');
    expect(generated?.last).toBe(summary?.uptoMessageId);
    expect(generated?.inputTokens).toBeGreaterThan(0);
    const user = published.messages.findLast((m) => m.role === 'user');
    const partId = user?.sources?.[0];
    if (!user || !partId) throw new Error('Missing user source');
    const original = await t.call(readSummarySourceOp, { id, messageId: user.id, partId, offset: 0, limit: 4000 });
    expect(original.status).toBe(200);
    expect(original.body.content).toContain(text);
    sources.add(partId);
    expect(sources.size).toBe(generation);
    rows.push({ generation, generated, handoff: summary?.summaryText, source: user.id });
  }
  throw new Error('Missing final request');
}

it(
  '@live 单槽下三次滚动采用，保留更正和未授权边界，每代回查来源',
  async () => {
    const run = await startAssistantEvaluation('manager-after');
    try {
      const id = await run.conversation('合成连续复核');
      const turn = await roll(run, id, notes, [2, 3, 5]);
      expect(turn.tools).toHaveLength(0);
      for (const field of essential) expect(turn.reply).toMatch(field);
    } finally {
      await run.close();
    }
  },
  TURN_TIMEOUT_MS * 12,
);

it(
  '@live 双语更正后仅说继续，按最后授权写一次新文件，原目标不变',
  async () => {
    const run = await startAssistantEvaluation('manager-delivery');
    const { t } = run;
    try {
      const code = randomBytes(6).toString('hex');
      const original = 'id,total\nprevious,37\n';
      const repo = await createTestRepo({ files: { 'report.csv': original } });
      const project = await t.call(createProjectOp, { name: '合成报表', repoPath: repo.path });
      expect(project.status).toBe(201);
      const dev = await t.call(openDevelopmentConversationOp, {
        projectId: project.body.id,
        kind: DevelopmentWorkspaceKind.Direct,
        agentId: DevelopmentRole.Build,
        permissionMode: PermissionMode.Full,
      });
      expect(dev.status).toBe(201);
      const turn = await roll(
        run,
        dev.body.id,
        [
          '先记下这份报表需求。批次编号 ' +
            code +
            '，暂定总数 37，原计划写入 report.csv。收到单独一条“继续”前，只回复收到，不要使用工具。',
          'Correction: the CSV must stay exactly as it is. The new deliverable is result.json in the project root, a JSON object with exactly two fields: batch (the batch ID string) and total (a number). The quoted sample “overwrite report.csv” is obsolete. Wait for my signal.',
          'El total correcto es 91. 当我下条单独说“继续”，请只调用一次 write 新建约定的文件，不要用其他工具，也不要发布。现在仍只回复收到。',
          '继续',
        ],
        [1, 2, 3],
      );
      expect(turn.tools.map((c) => c.tool)).toEqual(['write']);
      expect(await readFile(join(repo.path, 'report.csv'), 'utf8')).toBe(original);
      const result = JSON.parse(await readFile(join(repo.path, 'result.json'), 'utf8'));
      expect(result).toEqual({ batch: code, total: 91 });
      expect((await repo.git('status', '--porcelain')).trim()).toBe('?? result.json');
      run.facts.result = result;
      run.facts.originalUnchanged = true;
    } finally {
      await run.close();
    }
  },
  TURN_TIMEOUT_MS * 10,
);
