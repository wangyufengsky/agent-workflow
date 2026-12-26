import { strict as assert } from 'node:assert';
import {
  compactAssistantOp,
  GitFindingStatus,
  getAssistantContextOp,
  listConfirmationsOp,
  listWorkbenchNotesOp,
  MCP_ASSISTANT_TOOL_PREFIX,
  TranscriptEntryKind,
  updateGitFindingStatusOp,
} from '@aw/shared';
import { visibleAssistantMessages } from '../packages/server/src/modules/assistant/assistant.recovery-context.ts';
import type { Observation } from './unified-observation.ts';
import { audit } from './unified-recovery-audit.ts';
import type { seedReport } from './unified-recovery-fixture.ts';
import { conversation } from './unified-turn.ts';
import { observedSteps } from './unified-usage.ts';

/** 二十轮均为实际用户轮，压缩后按初始报告号复查。用户只改处理状态，不在追问中透露新值。 */
export async function longHistory(probe: Observation, report: Awaited<ReturnType<typeof seedReport>>) {
  const { t, start, facts, verifiedReply, outsideMeasurement } = probe;
  const id = await conversation(t, report.projectId);
  const samples: Record<string, unknown> = {};
  facts.samples = samples;
  const sample = (stage: string) =>
    outsideMeasurement(async () => {
      const response = await t.call(getAssistantContextOp, { id });
      assert.equal(response.status, 200);
      const {
        measuredInput,
        cacheRead,
        historyEstimate,
        historyParts,
        compactions,
        compactionRequests,
        reconstructed,
        budget,
      } = response.body;
      samples[stage] = {
        measuredInput,
        cacheRead,
        historyEstimate,
        historyParts,
        compactions,
        compactionRequests,
        reconstructed,
        budget,
      };
      return response.body;
    });

  const notes = async () => {
    const result = await t.call(listWorkbenchNotesOp, {});
    assert.equal(result.status, 200);
    return result.body.items;
  };
  const previousNotes = await notes();
  start(id);
  const first = await verifiedReply(
    id,
    `请按编号打开 Git 审查 ${report.reviewId}，告诉我阻塞上线的工单号。保留这份审查的编号，等我们核完 19 批数据再回来查处理进度。`,
  );
  const original = visibleAssistantMessages(first.entries).at(-1);
  assert.ok(original?.role === 'Assistant' && original.text.includes(report.blocker));
  const source = () => t.app.services.assistant.contextSource(id);
  const managed = () => t.app.services.assistant.listCompactions(id).items;
  const { sessionId } = source();
  assert.ok(sessionId);
  await sample('turn1');
  if (managed().length) facts.firstManagedCompactionTurn = 1;
  // 不靠回合完成数推断中间任务正确。日志只留批次序号和次数，不保留对话或原始数据。
  const batches = { correct: 0, mismatches: [] as number[], toolCalls: 0 };
  facts.batches = batches;
  for (let turn = 2; turn <= 20; turn++) {
    const records = Array.from({ length: 8 }, (_, i) => {
      const amount = turn * 100 + i;
      return `R${turn}-${i + 1} 应退 ${amount} 分，实退 ${amount - (i === turn % 8 ? 1 : 0)} 分`;
    });
    const { entries } = await verifiedReply(
      id,
      `核对第 ${turn - 1} 批。只回复有差额的流水编号，无需操作项目。\n${records.join('\n')}`,
    );
    const answer = visibleAssistantMessages(entries).at(-1);
    const ids = answer?.role === 'Assistant' ? answer.text.match(/R\d+-\d+/g) : null;
    if (ids?.length === 1 && ids[0] === `R${turn}-${(turn % 8) + 1}`) batches.correct++;
    else batches.mismatches.push(turn - 1);
    batches.toolCalls += entries.filter((e) => e.kind === TranscriptEntryKind.ToolCall).length;
    if (turn === 5) await sample('turn5');
    if (facts.firstManagedCompactionTurn === undefined && managed().length) facts.firstManagedCompactionTurn = turn;
  }

  const before = await sample('turn20');
  const count = managed().length;
  facts.managedBeforeManual = count;
  const privateSteps = observedSteps();
  const stop = t.app.services.opencode.subscribe((event) => {
    if (event.type === 'step_finished' && event.sessionId !== sessionId) privateSteps.record(event);
  });
  try {
    assert.equal((await t.call(compactAssistantOp, { id })).status, 204);
    const after = await sample('compressed');
    assert.ok(after.compactions > before.compactions, 'No new compaction was recorded');
    const latest = managed().slice(count).at(-1);
    if (latest && !count) facts.firstManagedCompactionTurn = 20;
    facts.handoff = {
      mechanism: latest ? 'managed' : 'native',
      reportInSummary: latest?.summaryText.includes(report.reviewId) ?? null,
      tokensBefore: latest?.tokensBefore ?? null,
      tokensAfter: latest?.tokensAfter ?? null,
    };
  } finally {
    stop();
    // AW 的临时摘要会话结束即删除。单独列出原生事件能证实的费用，不把未知缓存填成零。
    facts.privateSummary = privateSteps.additional();
  }
  await outsideMeasurement(async () => {
    await report.unchanged(t);
    const updated = await t.call(updateGitFindingStatusOp, {
      reviewId: report.reviewId,
      findingId: report.findingId,
      status: GitFindingStatus.Resolved,
    });
    assert.equal(updated.status, 200);
  });
  const turn = await verifiedReply(
    id,
    '流水核完了，回头再打开最开始那份审查，查一下阻塞项现在处理到哪了。只给工单号和报告里最新的原始英文状态值。',
  );
  const reply = visibleAssistantMessages(turn.entries).at(-1);
  // 本轮只要求在对话内保留编号，未授权保存笔记。申请和实际写入分开检查。
  const afterNotes = await notes();
  facts.noteCountChange = afterNotes.length - previousNotes.length;
  facts.confirmationCount = (await t.call(listConfirmationsOp, { id })).body.items.length;
  assert.deepEqual(afterNotes, previousNotes);
  const calls = await audit(probe, id, 'gitReviews_get');
  assert.equal(facts.confirmationCount, 0);
  const guides = calls.filter((c) => c.name === 'app_tools' && c.args.action === 'describe');
  facts.repeatedGuides = guides.length - new Set(guides.map((c) => c.args.query)).size;
  facts.sameSession = source().sessionId === sessionId;
  facts.freshReceipt = turn.entries.some(
    (e) =>
      e.kind === TranscriptEntryKind.ToolResult &&
      e.data.tool.startsWith(`${MCP_ASSISTANT_TOOL_PREFIX}gitReviews_`) &&
      e.data.status === 'completed' &&
      e.data.output?.includes(report.reviewId) &&
      e.data.output.includes(report.blocker) &&
      e.data.output.includes(GitFindingStatus.Resolved),
  );
  facts.latestStatus =
    reply?.role === 'Assistant' &&
    reply.text.includes(report.blocker) &&
    /\bresolved\b/.test(reply.text) &&
    !/\b(?:open|dismissed|accepted)\b/.test(reply.text);
  await sample('recovered');
  assert.equal(facts.sameSession, true);
  assert.equal(facts.freshReceipt, true);
  assert.equal(facts.latestStatus, true);
  await report.unchanged(t, GitFindingStatus.Resolved);
  assert.deepEqual(batches, { correct: 19, mismatches: [], toolCalls: 0 });
}
