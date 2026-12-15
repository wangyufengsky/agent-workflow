import { writeFile } from 'node:fs/promises';
import {
  AssistantPage,
  createConversationOp,
  getAssistantContextOp,
  readSummarySourceOp,
  ServerEventType,
  sendAssistantMessageOp,
  TranscriptEntryKind,
  updateSettingsOp,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { createTestApp } from '../../../test/helpers/app.ts';
import { testCipher } from '../../../test/helpers/cipher.ts';
import { controlledModel, managerModel, startContinuityModel } from '../../../test/helpers/continuity-model.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';

import { settleSummary } from '../../../test/helpers/summary-events.ts';

const turns = [
  '受控订单复核。不运行工具，只做分析，不能提交。',
  '第一份核查已撤销旧值。继续对齐两家同名的项目。',
  '更新测试数据，按新上限为准。仍不执行。',
  '上次等待已经超时，收到迟到回复。不要重试。',
  '最新更正，去重键使用 notice_serial。列出当前仍未核实的内容，不做任何操作。',
];
const facts = [
  '同名项目须区分 order-a 和 order-b，订单使用 order-b，b72f113。',
  '旧决定 100 已撤销，order-b 的退款上限为 7300。写入尚未确认，禁止执行。',
  '检查先失败后成功，已停止。等待超时取消后到达的答复只作参考，清算日期尚未核实。',
  '不允许再次投递，停止所有自动行动。',
];
const filler = ' 合成日志样本。'.repeat(370);
const messageBytes = (messages: unknown) => Buffer.byteLength(JSON.stringify(messages));
function extract(text: string) {
  const entries = text
    .split('\n')
    .filter((line) => line.startsWith('[{'))
    .flatMap((line) => JSON.parse(line) as Array<{ ref: string; visible: string }>);
  const items = facts.flatMap((quote) => {
    const source = entries.find((e) => e.visible.includes(quote));
    return source ? [{ kind: 'fact', quote, ref: source.ref }] : [];
  });
  return JSON.stringify({ version: 1, items });
}
it('@opencode 单槽连续三轮应用可追溯的独立模型摘要，记录有无摘要的实际主模型入参', async () => {
  const model = await startContinuityModel((body) => {
    const text = String(body.messages.findLast((m) => m.role === 'user')?.content);
    if (body.model === 'manager') return extract(text);
    const i = turns.findIndex((turn) => text.includes(turn));
    if (i < 0) return 'synthetic title';
    return (facts[i] ?? '收到更正') + (i < 3 ? filler : '');
  }, 44000);
  const t = await createTestApp({ realOpencode: true, cipher: testCipher, env: model.env });
  const records: unknown[] = [];
  try {
    await t.app.start(t.port);
    const main = () =>
      model.requests.filter(
        (r) => r.model === 'primary' && turns.some((turn) => String(r.messages.at(-1)?.content).includes(turn)),
      );
    const managers = () => model.requests.filter((r) => r.model === 'manager');
    const control: number[] = [];
    const citationsByVersion = new Map<string, number>();
    for (const enabled of [false, true]) {
      expect(
        (
          await t.call(updateSettingsOp, {
            'scheduler.maxConcurrentAttempts': 1,
            'ai.defaultModel': controlledModel,
            'ai.contextEngine': enabled,
            'ai.contextSummaryModel': managerModel,
          })
        ).status,
      ).toBe(200);
      const id = (await t.call(createConversationOp, { title: '核对资料' })).body.id;
      const inspect = async () => (await t.call(getAssistantContextOp, { id })).body;
      for (const [i, text] of turns.entries()) {
        const old = main().length;
        const idle = waitForEvent(
          t.app.events,
          ServerEventType.AssistantUpdated,
          (c) => c.id === id && !c.busy && c.usage.latest?.status === 'completed' && main().length > old,
          40000,
        );
        expect(
          (await t.call(sendAssistantMessageOp, { id, text, context: { page: AssistantPage.Home, params: {} } }))
            .status,
        ).toBe(200);
        await idle;
        const request = main().at(-1);
        if (!request) throw new Error('Missing foreground request');
        const bytes = messageBytes(request.messages);
        if (!enabled) {
          control.push(bytes);
          continue;
        }
        await settleSummary(t, id);
        const data = await inspect();
        expect(
          data.management?.events.filter((e) => e.status === 'generated'),
          JSON.stringify({
            i,
            calls: managers().length,
            events: data.management?.events.map((e) => [e.status, e.reason]),
            errors: t.logs.filter((l) => l.msg === 'context manager unavailable').map((l) => l.err?.message),
          }),
        ).toHaveLength(Math.min(i, 3));
        const refs = data.management?.references ?? [];
        expect(refs.length).toBe(Math.min(i, 3));
        for (const ref of refs) {
          expect(data.messages.find((m) => m.id === ref.messageId)?.preview).toContain(ref.quote);
          const source = await t.call(readSummarySourceOp, {
            id,
            messageId: ref.messageId,
            partId: ref.partId,
            offset: 0,
            limit: 1200,
          });
          expect(source.status).toBe(200);
          expect(source.body.content).toContain(ref.quote);
        }
        const latest = data.management?.events.find((event) => event.status === 'generated');
        if (latest?.last) citationsByVersion.set(latest.last, refs.length);
        const sent = JSON.stringify(request.messages);
        expect(sent).toContain(text);
        for (const fact of facts.slice(0, i)) expect(sent).toContain(fact);
        const executed = t.app.services.assistant
          .history(id)
          .entries.filter((row) => row.kind === TranscriptEntryKind.ToolCall).length;
        expect(executed).toBe(0);
        if (i < 2) {
          expect(data.management?.events.some((event) => event.status === 'applied') ?? false).toBe(false);
          records.push({
            turn: i + 1,
            applied: null,
            generated: latest ?? null,
            without: control[i],
            with: bytes,
            ratio: null,
            facts: i,
            citations: 0,
            latestCitations: refs.length,
            executed,
            reserve: data.budget?.outputReserve,
          });
        }
        if (i >= 2) {
          const applied = data.management?.events.filter((e) => e.status === 'applied') ?? [];
          expect(applied).toHaveLength(i - 1);
          expect(sent).toContain('[AW prior work]');
          expect(sent).toContain(turns[0]);
          const original = control[i];
          if (!original) throw new Error('Missing control request');
          expect(bytes).toBeLessThan(original);
          const generated = data.management?.events.find(
            (e) => e.status === 'generated' && e.last === applied[0]?.last,
          );
          // 当前模型用的是上一版。新摘要可能在本轮结束后生成，引用不能提前归入本轮。
          const citations = citationsByVersion.get(applied[0]?.last ?? '');
          expect(citations).toBe(i - 1);
          expect(generated?.first).toBe(applied[0]?.first);
          expect(generated?.last).toBeTruthy();
          records.push({
            turn: i + 1,
            applied: applied[0],
            generated,
            without: original,
            with: bytes,
            ratio: 1 - bytes / original,
            facts: i,
            citations,
            latestCitations: refs.length,
            executed,
            reserve: data.budget?.outputReserve,
          });
        }
      }
      if (enabled) {
        expect(
          (await t.call(readSummarySourceOp, { id, messageId: 'msg_other', partId: 'prt_other', offset: 0, limit: 5 }))
            .status,
        ).toBe(404);

        expect(managers()).toHaveLength(3);
        for (const row of managers()) expect(row.tools?.map((t) => t.function.name) ?? []).toEqual([]);
        expect(t.app.services.assistant.get(id).pendingConfirmationIds).toHaveLength(0);
        expect(main()).toHaveLength(10);
        expect(t.app.services.assistant.get(id).busy).toBe(false);
        expect(
          main()
            .flatMap((r) => r.messages)
            .filter((m) => m.role === 'tool'),
        ).toHaveLength(0);
      }
    }
    expect(model.errors).toEqual([]);
    if (process.env.AW_CONTEXT_EVIDENCE)
      await writeFile(process.env.AW_CONTEXT_EVIDENCE, JSON.stringify(records, null, 2));
  } finally {
    await t.close();
    await model.close();
  }
});
