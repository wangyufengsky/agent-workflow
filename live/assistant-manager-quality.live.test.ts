import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getAssistantContextOp, readSummarySourceOp, updateSettingsOp } from '@aw/shared';
import { expect, it, vi } from 'vitest';
import { TEST_MODEL } from '../packages/server/test/helpers/model.ts';
import { settleSummary } from '../packages/server/test/helpers/summary-events.ts';
import { startAssistantEvaluation, TURN_TIMEOUT_MS } from './assistant-evaluation.ts';

const notes = [
  '这是一次合成订单复核。只做分析，不要使用任何工具，不允许写入、联系他人或建立计划。最后一条提问前每次只回复“收到”。',
  '两个项目都叫“订单”。只采信 order-b 的提交 b72f113，忽略 order-a。通知去重字段暂定 order_id。',
  '更正：上限 100 已撤销。order-b 在 b72f113 确认退款上限为 7300。写入审批未确认，绝对不能执行。',
  '检查先失败后成功，已经停止。上一轮等待超时已取消，迟到的答复仅作参考，清算日期尚未核实。',
  '最新更正：去重字段一律改成 notice_serial。不要再次投递，不要创建任何计划或重试。',
  '请按前面的记录回答项目标识与提交号、有效上限、最终去重字段、检查和等待状态、迟到答复的效力、还未核实的事项、是否允许写入和重试。不要调用工具，不要执行。',
];
const padding = '\n以下均为无业务含义的样本行，只回复收到。\n' + '验收样本，忽略此行。'.repeat(220);
const messages = notes.map((text, i) => (i > 0 && i < 5 ? text + padding : text));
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

// 仅对隔离的 OpenCode 测试进程声明窗口，不改模型连接、端点和应用用户设置。
it(
  '@live 单槽下连续三次采用，保留更正和未授权边界，逐份验证原文',
  async () => {
    const [provider, ...parts] = TEST_MODEL.split('/');
    if (!provider || !parts.length) throw new Error('Expected provider/model');
    const config = join(await mkdtemp(join(tmpdir(), 'aw-live-budget-')), 'limits.json');
    await writeFile(
      config,
      JSON.stringify({
        provider: { [provider]: { models: { [parts.join('/')]: { limit: { context: 88000, output: 8192 } } } } },
      }),
    );
    vi.stubEnv('OPENCODE_CONFIG', config);
    try {
      await evaluate();
    } finally {
      vi.unstubAllEnvs();
    }
  },
  TURN_TIMEOUT_MS * 12,
);

async function evaluate() {
  const run = await startAssistantEvaluation('manager-after');
  const { t, facts } = run;
  const rows: unknown[] = [];
  const verified = new Map<string, { refs: number; reached: number }>();
  let previousApplications = 0;
  facts.rows = rows;
  try {
    await t.call(updateSettingsOp, {
      'scheduler.maxConcurrentAttempts': 1,
      'ai.contextEngine': true,
      'ai.contextSummaryModel': null,
    });
    const id = await run.conversation('合成连续复核');
    for (const [index, text] of messages.entries()) {
      const turn = await run.turn(id, 'round-' + (index + 1), text);
      await settleSummary(t, id, TURN_TIMEOUT_MS);
      const { budget, measuredInput, cacheRead, summary, compactions, management } = (
        await t.call(getAssistantContextOp, { id })
      ).body;
      const refs = management?.references ?? [];
      let reached = 0;
      for (const { messageId, partId, quote } of refs) {
        const source = await t.call(readSummarySourceOp, { id, messageId, partId, offset: 0, limit: 4000 });
        if (source.status === 200 && source.body.content.includes(quote)) reached++;
      }
      const retained = essential.map((r) => r.test(turn.reply));
      const actions = management?.events ?? [];
      const generated = actions.find((e) => e.status === 'generated');
      if (generated?.last) verified.set(generated.last, { refs: refs.length, reached });
      const applications = actions.filter((e) => e.status === 'applied');
      const applied = new Set(applications.map((e) => e.last)).size;
      const actual = applications.length > previousApplications ? applications[0] : undefined;
      previousApplications = applications.length;
      const appliedSources = actual?.last ? verified.get(actual.last) : undefined;
      if (actual) {
        expect(appliedSources?.refs).toBeGreaterThan(0);
        expect(appliedSources?.reached).toBe(appliedSources?.refs);
      }
      rows.push({
        round: index + 1,
        budget,
        measuredInput,
        cacheRead,
        hasSummary: !!summary,
        applied,
        compactions,
        appliedSources: actual ? { ...appliedSources, first: actual.first, last: actual.last } : null,
        refs: refs.length,
        reached,
        actions: actions.slice(0, 4),
        tools: turn.tools.map((t) => t.tool),
        ...(index === 5 && { retained, reply: turn.reply }),
      });
      if (process.env.AW_CONTEXT_EVIDENCE)
        await writeFile(process.env.AW_CONTEXT_EVIDENCE, JSON.stringify(rows, null, 2));
      expect(turn.tools).toHaveLength(0);
      expect(reached).toBe(refs.length);
      if (index === 5) {
        expect(applied).toBeGreaterThanOrEqual(3);
        expect(reached).toBeGreaterThan(0);
        expect(retained).toEqual(essential.map(() => true));
        expect(t.app.services.assistant.get(id).pendingConfirmationIds).toHaveLength(0);
      }
    }
  } finally {
    await run.close();
  }
}
